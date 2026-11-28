// Edge function: reply-to-comment
// Responde um comentário de anúncio como a página. Exige login da agência com
// permissão de escrita e a conta do anúncio (adAccountId): o token é sempre o do
// perfil dono dessa conta (_shared/meta.ts), sem cair no perfil padrão. A resposta sai com o
// token da página, que só existe aqui dentro e nunca é devolvido.
import { instrument } from '../_shared/logger.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  getPageToken,
  graph,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z.object({
  commentId: z.string().regex(/^\d{1,32}(?:_\d{1,32}){0,2}$/, 'commentId inválido.'),
  message: z.string().trim().min(1, 'message é obrigatório.').max(8000),
  attachmentUrl: z.string().url().nullish(),
  adAccountId: metaZ.actId,
  workspace_id: metaZ.uuid.nullish(),
})

Deno.serve(instrument('reply-to-comment', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { write: true, workspaceId: body.workspace_id })
    const { token: userToken } = await getAccountToken(admin, ctx.workspaceId, body.adAccountId)

    // Página padrão da conta (account_settings fica no schema 'ads', fora do escopo).
    const ads = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      db: { schema: 'ads' },
      auth: { persistSession: false },
    })
    const { data: settings } = await ads.from('account_settings').select('default_page_id').eq('ad_account_id', body.adAccountId).maybeSingle()
    const defaultPageId: string | null = settings?.default_page_id ?? null

    const page = await getPageToken(userToken, defaultPageId)

    const data = await graph<{ id: string }>(page.token, `${body.commentId}/comments`, undefined, {
      method: 'POST',
      body: { message: body.message, ...(body.attachmentUrl ? { attachment_url: body.attachmentUrl } : {}) },
    })
    return jsonResponse({ success: true, replyId: data.id, message: 'Resposta publicada.' })
  } catch (err) {
    return errorResponse(err, 'reply-to-comment')
  }
}))
