// Edge function: fetch-meta-data
// Leitura genérica de campanhas/conjuntos/anúncios de uma conta (ou de uma
// campanha/conjunto específico). Exige login da agência; o token é o do perfil
// dono da conta (_shared/meta.ts). fbConnectionId do body é ignorado.
// O objeto pedido por ID precisa pertencer à conta informada.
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
  MetaGraphError,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z.object({
  endpoint: z.enum(['campaigns', 'adsets', 'ads', 'campaign', 'campaign_adsets', 'campaign_ads', 'adset_ads'], {
    errorMap: () => ({ message: 'endpoint desconhecido.' }),
  }),
  accountId: metaZ.actId,
  params: z
    .object({
      fields: z.string().max(2000).optional(),
      filtering: z.union([z.string().max(4000), z.array(z.unknown())]).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      date_preset: z.string().regex(/^[a-z_0-9]{1,40}$/).optional(),
      time_range: z.object({ since: z.string(), until: z.string() }).optional(),
      campaignId: metaZ.objectId.optional(),
      adsetId: metaZ.objectId.optional(),
    })
    .default({}),
  workspace_id: metaZ.uuid.nullish(),
})

const BY_ID: Record<string, { key: 'campaignId' | 'adsetId'; edge: string }> = {
  campaign: { key: 'campaignId', edge: '' },
  campaign_adsets: { key: 'campaignId', edge: '/adsets' },
  campaign_ads: { key: 'campaignId', edge: '/ads' },
  adset_ads: { key: 'adsetId', edge: '/ads' },
}

const NOT_FOUND_OK = new Set(['campaign', 'campaign_adsets', 'campaign_ads'])

Deno.serve(instrument('fetch-meta-data', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  let endpoint: string | null = null
  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    endpoint = body.endpoint
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)
    const p = body.params

    const query = {
      fields: p.fields,
      filtering: Array.isArray(p.filtering) ? JSON.stringify(p.filtering) : p.filtering,
      limit: p.limit,
      date_preset: p.date_preset,
      time_range: p.time_range ? JSON.stringify(p.time_range) : undefined,
    }

    let path: string
    const byId = BY_ID[body.endpoint]
    if (byId) {
      const id = p[byId.key]
      if (!id) throw new HttpError(400, `params.${byId.key} é obrigatório para ${body.endpoint}.`)
      // A autorização é por conta: o objeto tem que ser dela.
      const owner = await graph<{ account_id?: string }>(token, id, { fields: 'account_id' })
      if (owner.account_id && `act_${owner.account_id}` !== body.accountId) {
        throw new HttpError(403, 'Este objeto não pertence à conta informada.')
      }
      path = `${id}${byId.edge}`
    } else {
      path = `${body.accountId}/${body.endpoint}`
    }

    const data = await graph<Record<string, unknown> & { paging?: { cursors?: unknown } }>(token, path, query)
    // paging.next/previous trazem token na URL: devolve só os cursores.
    if (data.paging) data.paging = data.paging.cursors ? { cursors: data.paging.cursors } : undefined
    return jsonResponse(data)
  } catch (err) {
    // Campanha arquivada/apagada: resposta vazia, como antes.
    if (err instanceof MetaGraphError && err.metaCode === 100 && endpoint && NOT_FOUND_OK.has(endpoint)) {
      return jsonResponse({ data: null, not_found: true, message: 'A campanha pode ter sido arquivada ou apagada.' })
    }
    return errorResponse(err, 'fetch-meta-data')
  }
}))
