// Edge function: search-meta-geo
// Busca localizações (cidade, estado, país) para segmentação de anúncios.
// Exige login da agência. Com accountId usa o perfil dono da conta; sem ele,
// o perfil padrão do workspace (_shared/meta.ts). Token e userId do body são
// ignorados.
// Contrato mantido: falha da Meta responde 200 com { error, results: [] }.
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  getWorkspaceToken,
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
  query: z.string({ invalid_type_error: 'query precisa ser texto.' }).trim().min(1, 'query é obrigatório.').max(200),
  accountId: metaZ.actId.nullish(),
  workspace_id: metaZ.uuid.nullish(),
})

const BRASIL = new Set(['brasil', 'br', 'brasil inteiro', 'todo o brasil', 'brazil'])

interface MetaGeo {
  key?: string
  id?: string
  name?: string
  type?: string
  country_code?: string
  country_name?: string
  region?: string
  region_id?: number | string
}

Deno.serve(instrument('search-meta-geo', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const query = body.query

    // Atalho fixo: "Brasil" e variações viram o país inteiro.
    if (BRASIL.has(query.toLowerCase())) {
      return jsonResponse({
        success: true,
        query,
        locations: [{ key: 'BR', name: 'Brazil', type: 'country', country_code: 'BR', country_name: 'Brazil' }],
        count: 1,
      })
    }

    const { token } = body.accountId
      ? await getAccountToken(admin, ctx.workspaceId, body.accountId)
      : await getWorkspaceToken(admin, ctx.workspaceId)

    let data: { data?: MetaGeo[] }
    try {
      // Nomes em inglês (ex.: "New York", não "Nova Iorque").
      data = await graph<{ data?: MetaGeo[] }>(token, 'search', {
        type: 'adgeolocation',
        q: query,
        location_types: JSON.stringify(['city', 'region', 'country']),
        limit: 20,
        locale: 'en_US',
      }, { timeoutMs: 5_000 })
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) throw err
      return jsonResponse({
        error: err instanceof HttpError ? err.message : 'Erro ao buscar localizações na Meta.',
        error_code: err instanceof MetaGraphError ? err.metaCode : null,
        error_subcode: err instanceof MetaGraphError ? err.metaSubcode : null,
        results: [],
      })
    }

    const locations = (data.data ?? []).map((item) => ({
      key: item.key || item.id,
      name: item.name,
      type: item.type,
      country_code: item.country_code || null,
      country_name: item.country_name || null,
      region: item.region || null,
      region_id: item.region_id || null,
    }))
    return jsonResponse({ success: true, query, locations, results: locations, count: locations.length })
  } catch (err) {
    return errorResponse(err, 'search-meta-geo')
  }
}))
