// Edge function: manage-meta-campaign
// Altera campanha/conjunto/anúncio na Meta (status, orçamento, nome, UTM,
// segmentação, copy) ou apaga. Exige login da agência com permissão de escrita;
// o token é o do perfil dono da conta (_shared/meta.ts), nunca vem do body.
// O objeto alterado precisa pertencer à conta informada.
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  handleCors,
  HttpError,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const ACTIONS = [
  'toggle_status',
  'update_budget',
  'update_url_tags',
  'update_name',
  'update_adset',
  'update_campaign',
  'update_ad_copy',
  'delete',
] as const

const bodySchema = z.object({
  action: z.enum(ACTIONS, { errorMap: () => ({ message: 'Ação desconhecida.' }) }),
  entityId: metaZ.objectId,
  entityType: z.enum(['campaign', 'adset', 'ad']).optional(),
  value: z.union([z.string().max(2000), z.number()]).optional(),
  accountId: metaZ.actId,
  changes: z.record(z.unknown()).optional(),
  workspace_id: metaZ.uuid.nullish(),
})

const TABLE_BY_TYPE: Record<string, string> = { campaign: 'campaigns', adset: 'adsets', ad: 'ads' }

type Dict = Record<string, unknown>

/** Orçamento: número já vem em centavos; texto vem em reais (como antes). */
function toBudget(v: unknown): number {
  const n = typeof v === 'number' ? v : parseInt(String(v)) * 100
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, 'Orçamento inválido.')
  return n
}

function pick(changes: Dict, ...keys: string[]): unknown {
  for (const k of keys) if (changes[k] !== undefined && changes[k] !== null && changes[k] !== '') return changes[k]
  return undefined
}

Deno.serve(instrument('manage-meta-campaign', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const input = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { write: true, workspaceId: input.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, input.accountId)
    const { action, entityId, entityType, value, accountId } = input
    const changes = (input.changes ?? {}) as Dict

    // A autorização é por conta: o objeto tem que ser dela.
    const owner = await graph<{ account_id?: string }>(token, entityId, { fields: 'account_id' })
    if (owner.account_id && `act_${owner.account_id}` !== accountId) {
      throw new HttpError(403, 'Este objeto não pertence à conta informada.')
    }

    const tableName = entityType ? TABLE_BY_TYPE[entityType] : undefined

    if (action === 'delete') {
      const result = await graph<{ success?: boolean }>(token, entityId, undefined, { method: 'DELETE' })
      if (result.success && tableName) {
        const { error: dbError } = await admin.from(tableName).delete().eq('id', entityId)
        if (dbError) console.error('[manage-meta-campaign] erro ao apagar do banco local:', dbError.message)
      }
      return jsonResponse({ success: true, meta_response: result })
    }

    const body: Dict = {}
    const dbUpdateData: Dict = {}
    const exigeValor = () => {
      if (value === undefined || value === '') throw new HttpError(400, `value é obrigatório para ${action}.`)
      return value
    }

    if (action === 'toggle_status') {
      body.status = dbUpdateData.status = exigeValor()
    } else if (action === 'update_budget') {
      body.daily_budget = dbUpdateData.daily_budget = exigeValor()
    } else if (action === 'update_url_tags') {
      body.url_tags = exigeValor()
    } else if (action === 'update_name') {
      body.name = dbUpdateData.name = exigeValor()
    } else if (action === 'update_adset') {
      if (!input.changes) throw new HttpError(400, 'changes é obrigatório para update_adset.')
      if (changes.name) body.name = dbUpdateData.name = changes.name
      const budget = pick(changes, 'daily_budget', 'dailyBudget')
      if (budget !== undefined) body.daily_budget = dbUpdateData.daily_budget = toBudget(budget)
      const og = pick(changes, 'optimization_goal', 'optimizationGoal')
      if (og !== undefined) body.optimization_goal = dbUpdateData.optimization_goal = og
      const be = pick(changes, 'billing_event', 'billingEvent')
      if (be !== undefined) body.billing_event = dbUpdateData.billing_event = be
      const bid = pick(changes, 'bid_amount', 'bidAmount')
      if (bid !== undefined) body.bid_amount = dbUpdateData.bid_amount = bid
      const po = pick(changes, 'promoted_object', 'promotedObject')
      if (po !== undefined) body.promoted_object = dbUpdateData.promoted_object = po

      const t = changes.targeting as Dict | undefined
      if (t && typeof t === 'object') {
        const targeting: Dict = {}
        if (t.age_min !== undefined) targeting.age_min = t.age_min
        if (t.age_max !== undefined) targeting.age_max = t.age_max
        if (t.genders) targeting.genders = Array.isArray(t.genders) ? t.genders : [t.genders]
        if (t.geo_locations) targeting.geo_locations = t.geo_locations
        if (t.flexible_spec) targeting.flexible_spec = t.flexible_spec
        if (t.targeting_automation) targeting.targeting_automation = t.targeting_automation
        if (Object.keys(targeting).length > 0) {
          body.targeting = targeting
          dbUpdateData.targeting = t
        }
      }
      if (Object.keys(body).length === 0) throw new HttpError(400, 'Nenhum campo válido para atualizar no conjunto.')
    } else if (action === 'update_campaign') {
      if (!input.changes) throw new HttpError(400, 'changes é obrigatório para update_campaign.')
      if (changes.name) body.name = dbUpdateData.name = changes.name
      const daily = pick(changes, 'daily_budget', 'dailyBudget')
      if (daily !== undefined) body.daily_budget = dbUpdateData.daily_budget = toBudget(daily)
      const lifetime = pick(changes, 'lifetime_budget', 'lifetimeBudget')
      if (lifetime !== undefined) body.lifetime_budget = dbUpdateData.lifetime_budget = toBudget(lifetime)
      const bs = pick(changes, 'bid_strategy', 'bidStrategy')
      if (bs !== undefined) body.bid_strategy = dbUpdateData.bid_strategy = bs
      const cap = pick(changes, 'spend_cap', 'spendCap')
      if (cap !== undefined) body.spend_cap = cap
      if (Object.keys(body).length === 0) throw new HttpError(400, 'Nenhum campo válido para atualizar na campanha.')
    } else if (action === 'update_ad_copy') {
      if (!input.changes) throw new HttpError(400, 'changes é obrigatório para update_ad_copy.')
      const adInfo = await graph<{
        creative?: { object_story_spec?: { page_id?: string; link_data?: Dict }; instagram_actor_id?: string }
      }>(token, entityId, { fields: 'creative{object_story_spec,instagram_actor_id},adset_id' })

      const current = adInfo.creative?.object_story_spec ?? {}
      const pageId = current.page_id || (changes.page_id as string | undefined)
      const instagramActorId = adInfo.creative?.instagram_actor_id || (changes.instagram_actor_id as string | undefined)
      if (!pageId) throw new HttpError(400, 'page_id é obrigatório para criar o criativo.')

      const linkData = (current.link_data ?? {}) as Dict & { call_to_action?: { type?: string } }
      const newLinkData: Dict = {
        link: changes.destination_url || linkData.link,
        message: changes.primary_text !== undefined ? changes.primary_text : linkData.message,
        name: changes.headline !== undefined ? changes.headline : linkData.name,
        description: changes.description !== undefined ? changes.description : linkData.description,
        call_to_action: { type: changes.cta_type || linkData.call_to_action?.type || 'LEARN_MORE' },
      }
      const imageHash = changes.image_hash || linkData.image_hash
      if (imageHash) newLinkData.image_hash = imageHash
      const newObjectStorySpec = { page_id: pageId, link_data: newLinkData }

      const created = await graph<{ id: string }>(token, `${accountId}/adcreatives`, undefined, {
        method: 'POST',
        body: {
          name: `Updated Creative - ${new Date().toISOString()}`,
          object_story_spec: newObjectStorySpec,
          ...(instagramActorId ? { instagram_actor_id: instagramActorId } : {}),
        },
      })
      body.creative = { creative_id: created.id }
      dbUpdateData.creative = { object_story_spec: newObjectStorySpec, creative_id: created.id }
    }

    const result = await graph<{ success?: boolean }>(token, entityId, undefined, { method: 'POST', body })

    if (result.success && tableName && Object.keys(dbUpdateData).length > 0) {
      const { error: dbError } = await admin.from(tableName).update(dbUpdateData).eq('id', entityId)
      if (dbError) console.error('[manage-meta-campaign] erro ao atualizar banco local:', dbError.message)
    }

    return jsonResponse({ success: true, meta_response: result, updated_fields: Object.keys(body) })
  } catch (err) {
    return errorResponse(err, 'manage-meta-campaign')
  }
}))
