// Edge function: list-pixels
// Lista os pixels de uma conta de anúncio. Exige login da agência; o token é o
// do perfil dono da conta (resolvido em _shared/meta.ts), nunca vem do body.
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z.object({
  accountId: metaZ.actId,
  workspace_id: metaZ.uuid.nullish(),
})

Deno.serve(instrument('list-pixels', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)

    const res = await graph<{ data?: { id: string; name: string }[] }>(
      token,
      `${body.accountId}/adspixels`,
      { fields: 'id,name', limit: 100 },
    )
    return jsonResponse({ pixels: res.data ?? [] })
  } catch (err) {
    return errorResponse(err, 'list-pixels')
  }
}))
