// Edge function: fetch-ad-comments
// Lista os comentários do post de um anúncio, com sentimento básico.
// Exige login da agência e a conta do anúncio (adAccountId): o token é sempre o
// do perfil dono dessa conta (_shared/meta.ts), sem cair no perfil padrão. Os comentários
// são lidos com o token da página, que só existe aqui dentro e nunca sai.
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

const storyId = z.string().regex(/^\d{1,32}(?:_\d{1,32})?$/, 'postId inválido.')

const bodySchema = z.object({
  adId: metaZ.objectId.nullish(),
  postId: storyId.nullish(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  adAccountId: metaZ.actId,
  workspace_id: metaZ.uuid.nullish(),
})

const POSITIVE = ['ótimo', 'excelente', 'maravilhoso', 'perfeito', 'amei', 'adorei', 'parabéns', 'recomendo', 'top', 'incrível', 'bom', 'boa', 'legal', 'love', 'great', 'amazing', 'awesome']
const NEGATIVE = ['ruim', 'péssimo', 'horrível', 'caro', 'decepcionado', 'nunca', 'golpe', 'fraude', 'scam', 'fake', 'não comprem', 'não recomendo', 'bad', 'terrible', 'worst']

function sentimentOf(message: string | undefined): 'positive' | 'negative' | 'neutral' {
  const text = (message || '').toLowerCase()
  const pos = POSITIVE.some((w) => text.includes(w))
  const neg = NEGATIVE.some((w) => text.includes(w))
  if (neg) return 'negative'
  return pos ? 'positive' : 'neutral'
}

Deno.serve(instrument('fetch-ad-comments', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token: userToken } = await getAccountToken(admin, ctx.workspaceId, body.adAccountId)

    // Página padrão da conta (account_settings fica no schema 'ads', fora do escopo).
    const ads = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      db: { schema: 'ads' },
      auth: { persistSession: false },
    })
    const { data: settings } = await ads.from('account_settings').select('default_page_id').eq('ad_account_id', body.adAccountId).maybeSingle()
    const defaultPageId: string | null = settings?.default_page_id ?? null

    const page = await getPageToken(userToken, defaultPageId)

    let objectStoryId = body.postId ?? null
    if (body.adId && !objectStoryId) {
      const ad = await graph<{ creative?: { effective_object_story_id?: string } }>(userToken, body.adId, {
        fields: 'creative{effective_object_story_id}',
      })
      objectStoryId = ad.creative?.effective_object_story_id ?? null
    }
    if (!objectStoryId || !storyId.safeParse(objectStoryId).success) {
      return jsonResponse({ comments: [], total: 0, message: 'No post ID found for this ad' })
    }

    const data = await graph<{ data?: { message?: string }[]; paging?: { cursors?: unknown } }>(page.token, `${objectStoryId}/comments`, {
      fields: 'id,message,from,created_time,like_count,comment_count,is_hidden,can_reply_privately,attachment,replies{id,message,from,created_time,like_count}',
      limit: body.limit,
      order: 'reverse_chronological',
    })
    const comments = (data.data ?? []).map((c) => ({ ...c, sentiment: sentimentOf(c.message) }))

    // Só os cursores: paging.next traz o token da página na URL.
    return jsonResponse({ comments, total: comments.length, paging: data.paging?.cursors ? { cursors: data.paging.cursors } : undefined })
  } catch (err) {
    return errorResponse(err, 'fetch-ad-comments')
  }
}))
