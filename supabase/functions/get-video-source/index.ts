// Edge function: get-video-source
// Descobre a URL do vídeo (source) e a miniatura de um vídeo/anúncio da Meta,
// para preview. Exige login da agência. Com accountId usa o perfil dono da
// conta; sem ele, o perfil padrão do workspace (_shared/meta.ts).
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

const bodySchema = z
  .object({
    videoId: metaZ.objectId.nullish(),
    adId: metaZ.objectId.nullish(),
    creativeId: metaZ.objectId.nullish(),
    accountId: metaZ.actId.nullish(),
    workspace_id: metaZ.uuid.nullish(),
  })
  .refine((b) => !!b.videoId || !!b.adId || !!b.creativeId, { message: 'Informe videoId, adId ou creativeId.', path: ['videoId'] })

interface MetaVideo {
  id?: string
  source?: string
  picture?: string
  thumbnails?: { data?: { uri?: string }[] }
  description?: string
  title?: string
}

interface VideoResult {
  source: string | null
  picture: string | null
  description: string | null
  title: string | null
}

const VAZIO: VideoResult = { source: null, picture: null, description: null, title: null }

function bestThumbnail(v: MetaVideo): string | null {
  const list = v.thumbnails?.data ?? []
  return list[list.length - 1]?.uri || v.picture || null
}

Deno.serve(instrument('get-video-source', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = body.accountId
      ? await getAccountToken(admin, ctx.workspaceId, body.accountId)
      : await getWorkspaceToken(admin, ctx.workspaceId)

    // Estratégias em paralelo; falha de uma não derruba as outras.
    const strategies: Promise<VideoResult>[] = []

    if (body.videoId) {
      strategies.push((async () => {
        try {
          const v = await graph<MetaVideo>(token, body.videoId!, { fields: 'source,picture,thumbnails,description,title' })
          if (v.source) return { source: v.source, picture: bestThumbnail(v), description: v.description || null, title: v.title || null }
        } catch { /* tenta as outras */ }
        return VAZIO
      })())
    }

    if (body.adId) {
      strategies.push((async () => {
        try {
          const ad = await graph<{
            creative?: {
              video_id?: string
              body?: string
              title?: string
              object_story_spec?: {
                link_data?: { description?: string; link_description?: string; caption?: string; name?: string }
                video_data?: { video_id?: string; description?: string; title?: string; link_description?: string; caption?: string }
              }
            }
          }>(token, body.adId!, {
            fields: 'creative{video_id,body,title,object_story_spec{link_data{description,link_description,caption,name},video_data{video_id,description,title,link_description,caption}}}',
          })
          const linkData = ad.creative?.object_story_spec?.link_data ?? {}
          const videoData = ad.creative?.object_story_spec?.video_data ?? {}
          const foundVideoId = ad.creative?.video_id || videoData.video_id
          const description = linkData.description || linkData.link_description || linkData.caption
            || videoData.description || videoData.link_description || videoData.caption || ad.creative?.body || null
          const title = linkData.name || videoData.title || ad.creative?.title || null
          if (foundVideoId && /^\d{1,32}$/.test(foundVideoId)) {
            const v = await graph<MetaVideo>(token, foundVideoId, { fields: 'source,picture,thumbnails' })
            if (v.source) return { source: v.source, picture: bestThumbnail(v), description, title }
          }
        } catch { /* tenta as outras */ }
        return VAZIO
      })())
    }

    if (body.videoId && body.accountId) {
      strategies.push((async () => {
        try {
          const list = await graph<{ data?: MetaVideo[] }>(token, `${body.accountId}/advideos`, {
            fields: 'id,source,picture,thumbnails,description,title',
            limit: 50,
          })
          const found = list.data?.find((v) => v.id === body.videoId)
          if (found?.source) return { source: found.source, picture: bestThumbnail(found), description: found.description || null, title: found.title || null }
        } catch { /* tenta as outras */ }
        return VAZIO
      })())
    }

    const results = await Promise.all(strategies)
    const hit = results.find((r) => r.source)
    if (hit) return jsonResponse({ ...hit, success: true })
    return jsonResponse({ source: null, picture: null, success: false, error: 'Vídeo não disponível para preview.' })
  } catch (err) {
    return errorResponse(err, 'get-video-source')
  }
}))
