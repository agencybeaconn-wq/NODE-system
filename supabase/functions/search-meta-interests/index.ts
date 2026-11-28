// Edge function: search-meta-interests
// Busca interesses para segmentação de anúncios. Exige login da agência. Com
// accountId usa o perfil dono da conta; sem ele, o perfil padrão do workspace
// (_shared/meta.ts). Token e userId do body são ignorados.
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  getWorkspaceToken,
  graph,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z.object({
  query: z.string({ invalid_type_error: 'query precisa ser texto.' }).trim().min(1, 'query é obrigatório.').max(200),
  accountId: metaZ.actId.nullish(),
  workspace_id: metaZ.uuid.nullish(),
})

interface MetaInterest {
  id: string
  name?: string
  audience_size?: number
  path?: string[]
}

Deno.serve(instrument('search-meta-interests', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = body.accountId
      ? await getAccountToken(admin, ctx.workspaceId, body.accountId)
      : await getWorkspaceToken(admin, ctx.workspaceId)

    // Nomes em inglês para não vir nome traduzido.
    const data = await graph<{ data?: MetaInterest[] }>(token, 'search', {
      type: 'adinterest',
      q: body.query,
      limit: 20,
      locale: 'en_US',
    })
    const interests = (data.data ?? []).map((item) => ({
      id: item.id,
      name: item.name,
      audience_size: item.audience_size || null,
      path: item.path || [],
    }))
    return jsonResponse({ success: true, query: body.query, interests, results: interests, count: interests.length })
  } catch (err) {
    return errorResponse(err, 'search-meta-interests')
  }
}))
