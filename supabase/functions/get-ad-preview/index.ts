// Edge function: get-ad-preview
// Gera o iframe de preview de um anúncio Meta via /previews. Exige login da
// agência. Com accountId usa o perfil dono da conta; sem ele, o perfil padrão
// do workspace. Token resolvido em _shared/meta.ts, nunca vem do body.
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

const VALID_FORMATS = [
  'MOBILE_FEED_STANDARD',
  'DESKTOP_FEED_STANDARD',
  'FACEBOOK_STORY_MOBILE',
  'INSTAGRAM_STANDARD',
  'INSTAGRAM_STORY',
  'RIGHT_COLUMN_STANDARD',
] as const

const bodySchema = z.object({
  adId: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,32}$/, 'adId inválido.')),
  accountId: metaZ.actId.nullish(),
  // Formato desconhecido cai no padrão, como antes.
  format: z.string().nullish().transform((f) =>
    (VALID_FORMATS as readonly string[]).includes(f ?? '') ? f! : 'MOBILE_FEED_STANDARD'
  ),
  workspace_id: metaZ.uuid.nullish(),
})

Deno.serve(instrument('get-ad-preview', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = body.accountId
      ? await getAccountToken(admin, ctx.workspaceId, body.accountId)
      : await getWorkspaceToken(admin, ctx.workspaceId)

    const data = await graph<{ data?: { body: string }[] }>(token, `${body.adId}/previews`, { ad_format: body.format })
    if (data.data && data.data.length > 0) {
      return jsonResponse({ success: true, body: data.data[0].body, format: body.format })
    }
    return jsonResponse({ error: 'Nenhum preview disponível para este anúncio.', success: false })
  } catch (err) {
    return errorResponse(err, 'get-ad-preview')
  }
}))
