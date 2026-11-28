// Edge function: update-ad-creative
// Troca o criativo (imagem/vídeo) de um anúncio Meta existente sem recriar a
// campanha: cria um AdCreative novo e aplica no anúncio. Exige login da agência
// com permissão de escrita; o token é o do perfil dono da conta (_shared/meta.ts).
// Adoptado do Leverads.AI 2026-05-19.
import { instrument } from '../_shared/logger.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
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

const bodySchema = z.object({
  adId: metaZ.objectId,
  accountId: metaZ.actId,
  creative: z
    .object({
      type: z.enum(['image', 'video']),
      hash: z.string().min(1).max(128).optional(),
      videoId: metaZ.objectId.optional(),
      url: z.string().optional(),
    })
    .refine((c) => (c.type === 'video' ? !!c.videoId : !!c.hash), {
      message: 'Informe creative.hash (imagem) ou creative.videoId (vídeo).',
    }),
  copy: z
    .object({
      primaryText: z.string().max(5000).optional(),
      headline: z.string().max(500).optional(),
      description: z.string().max(1000).optional(),
      ctaType: z.string().regex(/^[A-Z_]{2,40}$/).optional(),
    })
    .optional(),
  workspace_id: metaZ.uuid.nullish(),
})

interface CallToAction {
  type?: string
  value?: { link?: string }
}

interface ObjectStorySpec {
  page_id?: string
  video_data?: { title?: string; message?: string; link_description?: string; call_to_action?: CallToAction }
  link_data?: { message?: string; name?: string; description?: string; link?: string; call_to_action?: CallToAction }
}

Deno.serve(instrument('update-ad-creative', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { write: true, workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)
    const { adId, accountId, creative, copy } = body

    const adData = await graph<{ name?: string; account_id?: string; creative?: { object_story_spec?: ObjectStorySpec } }>(
      token,
      adId,
      { fields: 'id,name,account_id,creative{id,object_story_spec,effective_object_story_id}' },
    )
    // O anúncio tem que ser da conta informada (a autorização foi por conta).
    if (adData.account_id && `act_${adData.account_id}` !== accountId) {
      throw new HttpError(403, 'Este anúncio não pertence à conta informada.')
    }

    const oss = adData.creative?.object_story_spec
    const pageId = oss?.page_id
    if (!pageId) throw new HttpError(422, 'Não foi possível descobrir a página do criativo atual do anúncio.')

    const fallbackLink = oss?.link_data?.link || 'https://example.com'
    const newObjectStorySpec = creative.type === 'video'
      ? {
        page_id: pageId,
        video_data: {
          video_id: creative.videoId,
          title: copy?.headline || oss?.video_data?.title || '',
          message: copy?.primaryText || oss?.video_data?.message || '',
          link_description: copy?.description || oss?.video_data?.link_description || '',
          call_to_action: {
            type: copy?.ctaType || oss?.video_data?.call_to_action?.type || 'LEARN_MORE',
            value: { link: oss?.video_data?.call_to_action?.value?.link || fallbackLink },
          },
        },
      }
      : {
        page_id: pageId,
        link_data: {
          image_hash: creative.hash,
          message: copy?.primaryText || oss?.link_data?.message || '',
          name: copy?.headline || oss?.link_data?.name || '',
          description: copy?.description || oss?.link_data?.description || '',
          link: fallbackLink,
          call_to_action: {
            type: copy?.ctaType || oss?.link_data?.call_to_action?.type || 'LEARN_MORE',
            value: { link: oss?.link_data?.call_to_action?.value?.link || fallbackLink },
          },
        },
      }

    const newCreative = await graph<{ id: string }>(token, `${accountId}/adcreatives`, undefined, {
      method: 'POST',
      body: {
        name: `Creative for ${adData.name ?? adId} - Updated ${new Date().toISOString()}`,
        object_story_spec: newObjectStorySpec,
      },
    })

    await graph(token, adId, undefined, { method: 'POST', body: { creative: { creative_id: newCreative.id } } })

    // Espelho local (schema 'ads', fora do escopo desta mudança): falha só gera aviso.
    const ads = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      db: { schema: 'ads' },
      auth: { persistSession: false },
    })
    const { error: dbError } = await ads
      .from('ads')
      .update({
        creative_id: newCreative.id,
        updated_at: new Date().toISOString(),
        video_id: creative.type === 'video' ? creative.videoId : null,
        creative_hash: creative.type === 'video' ? null : creative.hash,
      })
      .eq('id', adId)
    if (dbError) console.warn('[update-ad-creative] não atualizou o espelho local:', dbError.message)

    return jsonResponse({ success: true, adId, newCreativeId: newCreative.id, message: 'Criativo do anúncio atualizado.' })
  } catch (err) {
    return errorResponse(err, 'update-ad-creative')
  }
}))
