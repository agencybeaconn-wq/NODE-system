// Edge function: create-quick-campaign
// Cria Campaign + AdSets + Ads em lote (estrutura tipo "1-3-1") na Meta, tudo
// PAUSADO, com busca automática de pixel e página. Exige login da agência com
// permissão de escrita; o token é o do perfil dono da conta (_shared/meta.ts),
// nunca vem do body.
// Contrato mantido: erros de negócio/Meta respondem 200 com success:false e o
// que já foi criado (campaign_id, created_ad_sets...).
// Adoptado do Leverads.AI 2026-05-19.
import { instrument } from '../_shared/logger.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  type GraphParams,
  handleCors,
  HttpError,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z
  .object({
    accountId: metaZ.actId.optional(),
    apiAccountId: metaZ.actId.optional(),
    name: z.string().trim().min(1, 'name é obrigatório.').max(200),
    destinationUrl: z.string().url().optional(),
    pageId: metaZ.objectId.optional(),
    page_id: metaZ.objectId.optional(),
    instagram_actor_id: metaZ.objectId.optional(),
    budget: z.coerce.number().positive().max(1_000_000).optional(),
    targeting: z.record(z.unknown()).optional(),
    objective: z.string().optional(),
    structure: z.string().regex(/^\d{1,2}-\d{1,2}-\d{1,2}$/, 'structure no formato 1-3-1.').optional(),
    creativeHashes: z.array(z.string().min(1).max(128)).max(50).optional(),
    link_url: z.string().url().optional(),
    call_to_action: z.string().regex(/^[A-Z_]{2,40}$/).optional(),
    workspace_id: metaZ.uuid.nullish(),
  })
  .refine((b) => !!(b.accountId || b.apiAccountId), { message: 'accountId é obrigatório.', path: ['accountId'] })

type Dict = Record<string, unknown>

const OBJECTIVE_MAP: Record<string, string> = {
  SALES: 'OUTCOME_SALES',
  LEADS: 'OUTCOME_LEADS',
  TRAFFIC: 'OUTCOME_TRAFFIC',
  ENGAGEMENT: 'OUTCOME_ENGAGEMENT',
  AWARENESS: 'OUTCOME_AWARENESS',
}

const OPTIMIZATION_GOAL_MAP: Record<string, string> = {
  OUTCOME_SALES: 'OFFSITE_CONVERSIONS',
  OUTCOME_LEADS: 'LEAD_GENERATION',
  OUTCOME_TRAFFIC: 'LINK_CLICKS',
  OUTCOME_ENGAGEMENT: 'POST_ENGAGEMENT',
  OUTCOME_AWARENESS: 'REACH',
}

const DEFAULT_GEO = { countries: ['BR'] }

function formatGeoLocation(inputGeo: unknown): Dict | null {
  if (!inputGeo || (Array.isArray(inputGeo) && inputGeo.length === 0)) return null
  if (typeof inputGeo === 'object' && !Array.isArray(inputGeo)) {
    const g = inputGeo as Dict
    if (g.cities || g.regions || g.countries) return g
  }
  if (Array.isArray(inputGeo)) {
    const cities: Dict[] = [], regions: Dict[] = [], countries: unknown[] = []
    for (const item of inputGeo) {
      const obj = typeof item === 'object' && item !== null ? (item as Dict) : null
      const key = obj ? (obj.key || obj.id) : item
      const type = obj?.type
      if (type === 'region') regions.push({ key: String(key) })
      else if (type === 'country') countries.push(obj ? (obj.country_code || obj.key) : item)
      else cities.push({ key: String(key), radius: 40, distance_unit: 'kilometer' })
    }
    const result: Dict = {}
    if (cities.length) result.cities = cities
    if (regions.length) result.regions = regions
    if (countries.length) result.countries = countries
    return Object.keys(result).length ? result : DEFAULT_GEO
  }
  const key = typeof inputGeo === 'object' ? ((inputGeo as Dict).key || (inputGeo as Dict).id) : inputGeo
  return key ? { cities: [{ key: String(key), radius: 40, distance_unit: 'kilometer' }] } : DEFAULT_GEO
}

/** Primeiro item de uma lista da Graph; erro vira null (busca opcional). */
async function firstId(token: string, path: string, params: GraphParams): Promise<string | null> {
  try {
    const res = await graph<{ data?: { id: string }[] }>(token, path, params)
    return res.data?.[0]?.id ?? null
  } catch {
    return null
  }
}

const ok200 = (payload: Dict) => jsonResponse(payload, 200)
const metaMsg = (err: unknown) => (err instanceof Error ? err.message : String(err))

Deno.serve(instrument('create-quick-campaign', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const input = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { write: true, workspaceId: input.workspace_id })
    const apiAccountId = (input.accountId || input.apiAccountId)!
    const { token } = await getAccountToken(admin, ctx.workspaceId, apiAccountId)

    const name = input.name
    const finalDestinationUrl = input.destinationUrl || 'https://lever.dev'
    const metaObjective = input.objective ? (OBJECTIVE_MAP[input.objective] || 'OUTCOME_TRAFFIC') : 'OUTCOME_TRAFFIC'

    const campaignPayload = {
      name: `${name} [${new Date().toLocaleString('pt-BR')}]`,
      objective: metaObjective,
      status: 'PAUSED',
      special_ad_categories: ['NONE'],
      buying_type: 'AUCTION',
      is_adset_budget_sharing_enabled: false,
    }

    let campaignId: string
    try {
      campaignId = (await graph<{ id: string }>(token, `${apiAccountId}/campaigns`, undefined, { method: 'POST', body: campaignPayload })).id
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) throw err
      return ok200({ error: `Erro na campanha: ${metaMsg(err)}` })
    }

    const structurePattern = input.structure || '1-1-1'
    const [, numAdSets, numAdsPerSet] = structurePattern.split('-').map(Number)
    if (!numAdSets || !numAdsPerSet) {
      return ok200({ success: false, error: 'Estrutura inválida: conjuntos e anúncios precisam ser maiores que zero.', campaign_id: campaignId })
    }
    const budgetPerAdSet = input.budget ? Math.round(input.budget * 100 / numAdSets) : Math.round(1000 / numAdSets)

    let pageId = input.page_id || input.pageId || null
    if (!pageId) {
      try {
        const promote = await graph<{ promote_pages?: { data?: { id: string }[] } }>(token, apiAccountId, { fields: 'promote_pages' })
        pageId = promote.promote_pages?.data?.[0]?.id ?? null
      } catch { /* tenta as páginas do perfil */ }
      if (!pageId) pageId = await firstId(token, 'me/accounts', { fields: 'id' })
      if (!pageId) {
        return ok200({
          error: 'Nenhuma página vinculada à conta. Vincule uma no Gerenciador ou informe o Page ID.',
          campaign_id: campaignId,
        })
      }
    }

    const pixelId = await firstId(token, `${apiAccountId}/adspixels`, { fields: 'id,name' })

    const targetGoal = OPTIMIZATION_GOAL_MAP[metaObjective] || 'OFFSITE_CONVERSIONS'
    const optimizationConfig: Dict = {
      billing_event: 'IMPRESSIONS',
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      destination_type: 'WEBSITE',
      attribution_spec: [{ event_type: 'VIEW_THROUGH', window_days: 1 }, { event_type: 'CLICK_THROUGH', window_days: 1 }],
    }
    if (targetGoal === 'OFFSITE_CONVERSIONS' || metaObjective === 'OUTCOME_SALES') {
      if (pixelId) {
        optimizationConfig.optimization_goal = 'OFFSITE_CONVERSIONS'
        optimizationConfig.promoted_object = { pixel_id: pixelId, custom_event_type: 'PURCHASE' }
      } else {
        optimizationConfig.optimization_goal = 'LINK_CLICKS'
      }
    } else {
      optimizationConfig.optimization_goal = targetGoal
    }

    const targeting = input.targeting ?? {}
    const createdAdSets: string[] = [], createdAds: string[] = []
    const adSetDetails: { id: string; name: string }[] = []
    const hashes = input.creativeHashes ?? []
    const link = input.link_url || finalDestinationUrl
    const cta = { type: input.call_to_action || 'SHOP_NOW' }

    for (let adSetIndex = 1; adSetIndex <= numAdSets; adSetIndex++) {
      const adSetPayload = {
        name: `Conjunto ${adSetIndex} - ${name}`,
        campaign_id: campaignId,
        status: 'PAUSED',
        ...optimizationConfig,
        daily_budget: budgetPerAdSet,
        // age_max 65 e advantage_audience sempre ligados, como antes.
        targeting: {
          age_min: 18,
          ...targeting,
          age_max: 65,
          geo_locations: formatGeoLocation(targeting.geo_locations) || DEFAULT_GEO,
          targeting_automation: { advantage_audience: 1 },
        },
      }

      let adSetId: string
      try {
        adSetId = (await graph<{ id: string }>(token, `${apiAccountId}/adsets`, undefined, { method: 'POST', body: adSetPayload })).id
      } catch (err) {
        return ok200({
          success: false,
          error: `Campanha criada, mas erro no conjunto ${adSetIndex}: ${metaMsg(err)}`,
          campaign_id: campaignId,
          created_ad_sets: createdAdSets,
          error_details: err instanceof HttpError ? err.details : undefined,
        })
      }
      createdAdSets.push(adSetId)
      adSetDetails.push({ id: adSetId, name: adSetPayload.name })

      for (let adIndex = 1; adIndex <= numAdsPerSet; adIndex++) {
        const hash = hashes.length ? hashes[(adIndex - 1) % hashes.length] : null
        const linkData = hash
          ? { image_hash: hash, link, message: 'Clique e confira!', call_to_action: cta }
          : { link, message: `Clique e confira! (${adIndex}/${numAdsPerSet})`, call_to_action: cta }

        const adPayload = {
          name: `Anuncio ${adIndex} - Conjunto ${adSetIndex} - ${name}`,
          adset_id: adSetId,
          status: 'PAUSED',
          creative: {
            object_story_spec: {
              page_id: pageId,
              ...(input.instagram_actor_id ? { instagram_actor_id: input.instagram_actor_id } : {}),
              link_data: linkData,
            },
          },
        }
        try {
          createdAds.push((await graph<{ id: string }>(token, `${apiAccountId}/ads`, undefined, { method: 'POST', body: adPayload })).id)
        } catch (err) {
          return ok200({
            success: false,
            error: `Erro no anúncio ${adIndex}: ${metaMsg(err)}`,
            campaign_id: campaignId,
            created_ad_sets: createdAdSets,
            created_ads: createdAds,
            error_details: err instanceof HttpError ? err.details : undefined,
          })
        }
      }
    }

    // Espelho local (schema 'ads', fora do escopo desta mudança): falha só gera aviso.
    const ads = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      db: { schema: 'ads' },
      auth: { persistSession: false },
    })
    const now = new Date().toISOString()
    const numericAccount = apiAccountId.replace('act_', '')
    const { error: campErr } = await ads.from('campaigns').upsert({
      id: campaignId, account_id: numericAccount, name: campaignPayload.name, status: 'PAUSED',
      objective: metaObjective, start_time: now, platform: 'Meta Ads', created_at: now, last_updated_at: now,
    })
    if (campErr) console.warn('[create-quick-campaign] não gravou o espelho da campanha:', campErr.message)
    for (const d of adSetDetails) {
      const { error } = await ads.from('adsets').upsert({
        id: d.id, account_id: numericAccount, campaign_id: campaignId, name: d.name, status: 'PAUSED',
        daily_budget: budgetPerAdSet / 100, created_at: now, last_updated_at: now,
      })
      if (error) console.warn('[create-quick-campaign] não gravou o espelho do conjunto:', error.message)
    }

    return jsonResponse({
      success: true,
      campaign_id: campaignId,
      adset_ids: createdAdSets,
      ad_ids: createdAds,
      structure: structurePattern,
      summary: { campaigns: 1, ad_sets: createdAdSets.length, ads: createdAds.length },
      message: `Campanha criada! Estrutura: ${structurePattern}`,
    })
  } catch (err) {
    return errorResponse(err, 'create-quick-campaign')
  }
}))
