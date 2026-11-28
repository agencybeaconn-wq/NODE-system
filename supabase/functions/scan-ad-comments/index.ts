// Edge function: scan-ad-comments
// Varre os anúncios ativos de uma conta e lista os comentários sem resposta da
// página, priorizando perguntas e negativos, e gera insights.
// Exige login da agência. O token é o do perfil dono da conta (_shared/meta.ts);
// fbConnectionId do body é ignorado (sem escolher outro perfil). Os comentários
// são lidos com o token da página dona do post, que nunca sai daqui.
import { instrument } from '../_shared/logger.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  graphPaged,
  handleCors,
  jsonResponse,
  MetaGraphError,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z.object({
  adAccountId: metaZ.actId,
  limit: z.coerce.number().int().min(1).max(100).default(25),
  workspace_id: metaZ.uuid.nullish(),
})

const POSITIVE = ['ótimo', 'excelente', 'maravilhoso', 'perfeito', 'amei', 'adorei', 'parabéns', 'recomendo', 'top', 'incrível', 'bom', 'boa', 'legal', 'love', 'great', 'amazing', 'awesome', 'obrigado', 'obrigada', 'show', '❤️', '👏', '🔥', '💪', 'quero', 'como faço', 'interessado', 'qual o preço', 'quanto custa']
const NEGATIVE = ['ruim', 'péssimo', 'horrível', 'caro', 'decepcionado', 'nunca', 'golpe', 'fraude', 'scam', 'fake', 'não comprem', 'não recomendo', 'bad', 'terrible', 'worst', 'mentira', 'enganação', 'demora', 'atraso', 'não entregou', 'não chegou', 'roubou', 'furada']
const QUESTION = ['?', 'como', 'quanto', 'qual', 'onde', 'quando', 'quero', 'gostaria', 'preciso', 'procuro', 'pix', 'whatsapp', 'telefone', 'encomenda', 'entrega', 'frete', 'prazo', 'tamanho', 'cor', 'disponível', 'tem']

function analyzeSentiment(text: string): 'positive' | 'negative' | 'neutral' {
  const t = text.toLowerCase()
  if (NEGATIVE.some((w) => t.includes(w))) return 'negative'
  return POSITIVE.some((w) => t.includes(w)) ? 'positive' : 'neutral'
}

const needsReply = (text: string) => QUESTION.some((w) => text.toLowerCase().includes(w))

interface MetaComment {
  id: string
  message?: string
  from?: { id?: string; name?: string }
  created_time: string
  like_count?: number
  comment_count?: number
  is_hidden?: boolean
  comments?: { data?: { from?: { id?: string } }[] }
}

interface UnansweredRow {
  id: string
  message?: string
  from?: { id?: string; name?: string }
  created_time: string
  like_count?: number
  comment_count?: number
  is_hidden?: boolean
  sentiment: 'positive' | 'negative' | 'neutral'
  has_reply: false
  ad_id: string
  ad_name?: string
  campaign_id?: string
  campaign_name?: string
  post_id: string
}

interface MetaAd {
  id: string
  name?: string
  campaign?: { id?: string; name?: string }
  creative?: { effective_object_story_id?: string }
}

Deno.serve(instrument('scan-ad-comments', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const adAccountId = body.adAccountId
    const { token: userToken } = await getAccountToken(admin, ctx.workspaceId, adAccountId)

    // Página padrão da conta (account_settings fica no schema 'ads', fora do escopo).
    const ads = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      db: { schema: 'ads' },
      auth: { persistSession: false },
    })
    const { data: settings } = await ads.from('account_settings').select('default_page_id').eq('ad_account_id', adAccountId).maybeSingle()
    const defaultPageId: string | null = settings?.default_page_id ?? null

    // Tokens de página do perfil, por id da página.
    const pageTokens = new Map<string, string>()
    const diagnosticInfo = {
      defaultPageId,
      pagesFound: 0,
      pageIds: [] as string[],
      cachedPageTokens: 0,
      error: null as string | null,
    }
    try {
      const { data: pages } = await graphPaged<{ id: string; access_token?: string }>(userToken, 'me/accounts', {
        fields: 'id,name,access_token',
        limit: 100,
      }, { maxPages: 5 })
      diagnosticInfo.pagesFound = pages.length
      diagnosticInfo.pageIds = pages.map((p) => p.id)
      for (const p of pages) if (p.id && p.access_token) pageTokens.set(p.id, p.access_token)
      diagnosticInfo.cachedPageTokens = pageTokens.size
    } catch (err) {
      diagnosticInfo.error = err instanceof Error ? err.message : String(err)
    }

    // Post no formato PAGEID_POSTID: usa o token da página dona; senão a padrão; senão o do perfil.
    const tokenForPost = (postId: string) => {
      const pageId = postId.includes('_') ? postId.split('_')[0] : null
      if (pageId && pageTokens.has(pageId)) return pageTokens.get(pageId)!
      if (defaultPageId && pageTokens.has(defaultPageId)) return pageTokens.get(defaultPageId)!
      return userToken
    }

    const adsRes = await graph<{ data?: MetaAd[] }>(userToken, `${adAccountId}/ads`, {
      fields: 'id,name,campaign{id,name},creative{id,effective_object_story_id}',
      effective_status: "['ACTIVE']",
      limit: 50,
    })
    const activeAds = adsRes.data ?? []

    const rows: UnansweredRow[] = []
    let totalCommentsScanned = 0
    let permissionErrorCount = 0
    let permissionErrorMessage = ''
    const processed = new Set<string>()

    for (const ad of activeAds) {
      const postId = ad.creative?.effective_object_story_id
      if (!postId || processed.has(postId) || !/^\d{1,32}(?:_\d{1,32})?$/.test(postId)) continue
      processed.add(postId)
      try {
        const res = await graph<{ data?: MetaComment[] }>(tokenForPost(postId), `${postId}/comments`, {
          fields: 'id,message,from,created_time,like_count,comment_count,is_hidden,comments{id,from,message}',
          limit: 50,
          order: 'reverse_chronological',
          filter: 'stream',
        })
        const comments = res.data ?? []
        totalCommentsScanned += comments.length
        for (const c of comments) {
          if (c.is_hidden) continue
          if (c.from?.id === defaultPageId) continue
          const pageReplied = (c.comments?.data ?? []).some((r) => r.from?.id === defaultPageId)
          if (pageReplied) continue
          rows.push({
            id: c.id,
            message: c.message,
            from: c.from,
            created_time: c.created_time,
            like_count: c.like_count,
            comment_count: c.comment_count,
            is_hidden: c.is_hidden,
            sentiment: analyzeSentiment(c.message || ''),
            has_reply: false,
            ad_id: ad.id,
            ad_name: ad.name,
            campaign_id: ad.campaign?.id,
            campaign_name: ad.campaign?.name,
            post_id: postId,
          })
        }
      } catch (err) {
        const m = err instanceof Error ? err.message : String(err)
        if ((err instanceof MetaGraphError && err.status === 403) || m.includes('pages_read_engagement') || m.includes('permission')) {
          permissionErrorCount++
          permissionErrorMessage = m
        }
        console.warn(`[scan-ad-comments] comentários do post falharam: ${m}`)
      }
    }

    // Perguntas primeiro, depois negativos, depois mais recentes.
    rows.sort((a, b) => {
      const qa = needsReply(a.message || ''), qb = needsReply(b.message || '')
      if (qa !== qb) return qa ? -1 : 1
      const na = a.sentiment === 'negative', nb = b.sentiment === 'negative'
      if (na !== nb) return na ? -1 : 1
      return new Date(b.created_time).getTime() - new Date(a.created_time).getTime()
    })

    const sample = (list: UnansweredRow[]) => list.slice(0, 5).map((c) => ({
      id: c.id,
      author: c.from?.name || 'Usuário',
      text: c.message,
      timestamp: c.created_time,
      sentiment: c.sentiment,
      ad_name: c.ad_name,
      ad_id: c.ad_id,
      post_id: c.post_id,
    }))

    const negatives = rows.filter((c) => c.sentiment === 'negative')
    const questions = rows.filter((c) => needsReply(c.message || ''))
    const insights: Record<string, unknown>[] = []
    if (negatives.length > 0) {
      insights.push({
        type: 'COMMENT',
        severity: 'HIGH',
        title: `🚨 ${negatives.length} comentário(s) negativo(s) sem resposta`,
        subtitle: 'Requer atenção imediata',
        unanswered_count: negatives.length,
        sample_comments: sample(negatives),
        automation_action: 'Responder Urgente',
      })
    }
    if (questions.length > 0) {
      insights.push({
        type: 'OPPORTUNITY',
        severity: 'MEDIUM',
        title: `💬 ${questions.length} pergunta(s) de potenciais clientes sem resposta`,
        subtitle: 'Possíveis leads aguardando',
        unanswered_count: questions.length,
        sample_comments: sample(questions),
        automation_action: 'Responder para Converter',
      })
    }
    if (rows.length > 0) {
      insights.unshift({
        type: 'COMMENT',
        severity: rows.length >= 10 ? 'HIGH' : 'MEDIUM',
        title: `📬 ${rows.length} comentário(s) aguardando resposta`,
        subtitle: `${negatives.length} negativos, ${questions.length} perguntas`,
        total_unanswered: rows.length,
        negative_count: negatives.length,
        question_count: questions.length,
        automation_action: 'Gerenciar Comentários',
      })
    }
    if (permissionErrorCount > 0) {
      insights.unshift({
        type: 'WARNING',
        severity: 'HIGH',
        title: '🔐 Erro de acesso aos comentários',
        subtitle: `${permissionErrorCount} anúncio(s) não puderam ser escaneados`,
        description: 'Não conseguimos o token da página para ler os comentários. Verifique se o perfil é administrador da página que publica os anúncios.',
        solution: 'Reconecte o perfil do Facebook em Conexões e aceite todas as permissões de página.',
        automation_action: 'Reconectar Perfil',
      })
    }

    return jsonResponse({
      success: true,
      scanned_ads: activeAds.length,
      total_comments_scanned: totalCommentsScanned,
      unanswered_count: rows.length,
      negative_unanswered: negatives.length,
      question_unanswered: questions.length,
      insights,
      unanswered_comments: rows,
      permission_error: permissionErrorCount > 0
        ? {
          count: permissionErrorCount,
          message: permissionErrorMessage,
          solution: 'Reconecte o perfil do Facebook, aceite "pages_read_engagement" e confira se ele é admin da página dos anúncios.',
        }
        : null,
      diagnostic: diagnosticInfo,
    })
  } catch (err) {
    return errorResponse(err, 'scan-ad-comments')
  }
}))
