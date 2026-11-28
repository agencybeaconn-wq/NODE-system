// Edge function: manage-custom-audiences
// Lista, cria (site / semelhante) e apaga públicos da Meta de uma conta.
// Exige login da agência (criar/apagar bloqueia perfil restrito); o token é o
// do perfil dono da conta (_shared/meta.ts), nunca vem do body.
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

const base = { accountId: metaZ.actId, workspace_id: metaZ.uuid.nullish() }

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('LIST'), ...base }),
  z.object({
    action: z.literal('CREATE_WEBSITE'),
    ...base,
    name: z.string().trim().min(1, 'name é obrigatório.').max(200),
    pixelId: metaZ.objectId,
    retentionDays: z.coerce.number().int().min(1).max(180).default(30),
    eventType: z.string().max(100).default('PageView'),
    urlContains: z.string().max(500).nullish(),
  }),
  z.object({
    action: z.literal('CREATE_LOOKALIKE'),
    ...base,
    name: z.string().trim().min(1, 'name é obrigatório.').max(200),
    originAudienceId: metaZ.objectId,
    ratio: z.coerce.number().min(0.01).max(0.2).default(0.01),
    country: z.string().regex(/^[A-Z]{2}$/, 'country com 2 letras (ex.: BR).').default('BR'),
  }),
  z.object({ action: z.literal('DELETE'), ...base, audienceId: metaZ.objectId }),
])

interface Audience {
  id: string
  time_created?: string | number
  [k: string]: unknown
}

Deno.serve(instrument('manage-custom-audiences', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { write: body.action !== 'LIST', workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)
    const act = body.accountId

    if (body.action === 'LIST') {
      // Uma lista que falha não esconde a outra (como antes).
      const safe = async (path: string, fields: string) => {
        try {
          return (await graph<{ data?: Audience[] }>(token, path, { fields, limit: 200 })).data ?? []
        } catch (err) {
          console.error(`[manage-custom-audiences] LIST ${path} falhou:`, err instanceof Error ? err.message : String(err))
          return []
        }
      }
      const [custom, saved] = await Promise.all([
        safe(`${act}/customaudiences`, 'id,name,subtype,description,time_created,rule,lookalike_spec,pixel_id,retention_days,approximate_count'),
        safe(`${act}/saved_audiences`, 'id,name,approximate_count,time_created,targeting'),
      ])
      const audiences = [
        ...custom.map((a) => ({ ...a, type: 'CUSTOM', origin: 'META' })),
        ...saved.map((a) => ({ ...a, type: 'SAVED', subtype: 'SAVED', origin: 'META' })),
      ].sort((a, b) => new Date(b.time_created || 0).getTime() - new Date(a.time_created || 0).getTime())
      return jsonResponse({ success: true, audiences })
    }

    if (body.action === 'CREATE_WEBSITE') {
      const filters: Record<string, string>[] = []
      if (body.eventType && body.eventType !== 'all') filters.push({ field: 'event', operator: 'eq', value: body.eventType })
      if (body.urlContains) filters.push({ field: 'url', operator: 'i_contains', value: body.urlContains })
      const rule = {
        inclusions: {
          operator: 'or',
          rules: [{
            event_sources: [{ id: body.pixelId, type: 'pixel' }],
            retention_seconds: body.retentionDays * 24 * 60 * 60,
            ...(filters.length > 0 ? { filter: { operator: 'and', filters } } : {}),
          }],
        },
      }
      // Público de site: sem subtype, a Meta deduz pela regra.
      const data = await graph<{ id: string }>(token, `${act}/customaudiences`, undefined, {
        method: 'POST',
        body: { name: body.name, rule, prefill: 1 },
      })
      return jsonResponse({ success: true, audience: { id: data.id, name: body.name } })
    }

    if (body.action === 'CREATE_LOOKALIKE') {
      const data = await graph<{ id: string }>(token, `${act}/customaudiences`, undefined, {
        method: 'POST',
        body: {
          name: body.name,
          subtype: 'LOOKALIKE',
          origin_audience_id: body.originAudienceId,
          // lookalike_spec exige o país.
          lookalike_spec: { type: 'custom_ratio', ratio: body.ratio, country: body.country },
        },
      })
      return jsonResponse({ success: true, audience: { id: data.id, name: body.name } })
    }

    // DELETE: o público tem que ser da conta informada.
    const owner = await graph<{ account_id?: string }>(token, body.audienceId, { fields: 'account_id' })
    if (owner.account_id && `act_${owner.account_id}` !== act) {
      throw new HttpError(403, 'Este público não pertence à conta informada.')
    }
    await graph(token, body.audienceId, undefined, { method: 'DELETE' })
    return jsonResponse({ success: true })
  } catch (err) {
    return errorResponse(err, 'manage-custom-audiences')
  }
}))
