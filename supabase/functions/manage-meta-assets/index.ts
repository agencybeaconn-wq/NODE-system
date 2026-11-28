// Edge function: manage-meta-assets
// Biblioteca de criativos de uma conta: lista imagens/vídeos (paginado), envia
// imagem, lista páginas e pixels. Aceita JSON ou multipart/form-data.
// Exige login da agência (UPLOAD bloqueia perfil restrito); o token é o do
// perfil dono da conta (_shared/meta.ts), nunca vem do body.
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
  requireAgency,
} from '../_shared/meta.ts'

// Cursor da Graph é base64url; nada além disso entra na URL.
const cursor = z.string().regex(/^[A-Za-z0-9_\-=]{1,512}$/).nullish()

const bodySchema = z.object({
  accountId: metaZ.actId,
  action: z.enum(['LIST', 'UPLOAD', 'getAdIdentities', 'getAccountPixels'], { errorMap: () => ({ message: 'Ação inválida.' }) }),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  type: z.string().transform((t) => t.toUpperCase()).pipe(z.enum(['ALL', 'IMAGE', 'VIDEO'])).nullish(),
  cursors: z.object({ images: cursor, videos: cursor }).partial().nullish(),
  // Base64 da imagem (~ até 30 MB de arquivo).
  fileData: z.string().max(40_000_000).nullish(),
  fileName: z.string().max(255).nullish(),
  workspace_id: metaZ.uuid.nullish(),
})

type Body = z.output<typeof bodySchema>

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/** Lê JSON ou multipart e valida no mesmo schema. */
async function readBody(req: Request): Promise<Body> {
  const contentType = req.headers.get('content-type') || ''
  let raw: Record<string, unknown>
  if (contentType.includes('application/json')) {
    try {
      raw = await req.json()
    } catch {
      throw new HttpError(400, 'Corpo da requisição precisa ser JSON válido.')
    }
  } else if (contentType.includes('multipart/form-data')) {
    const form = await req.formData()
    raw = {}
    for (const key of ['accountId', 'action', 'limit', 'type', 'workspace_id']) {
      const v = form.get(key)
      if (typeof v === 'string' && v !== '') raw[key] = v
    }
    const cursorsStr = form.get('cursors')
    if (typeof cursorsStr === 'string') {
      try {
        raw.cursors = JSON.parse(cursorsStr)
      } catch {
        raw.cursors = {}
      }
    }
    const file = form.get('file')
    if (file instanceof File) {
      raw.fileName = file.name
      raw.fileData = toBase64(new Uint8Array(await file.arrayBuffer()))
    }
  } else {
    throw new HttpError(415, 'Content-Type não suportado. Use application/json ou multipart/form-data.')
  }
  const parsed = bodySchema.safeParse(raw)
  if (!parsed.success) throw new HttpError(400, 'Dados inválidos na requisição.', parsed.error.flatten())
  return parsed.data
}

interface MetaImage {
  hash: string
  name?: string
  url?: string
  url_128?: string
  status?: { status?: string } | string
  created_time?: string
}

interface MetaVideo {
  id: string
  title?: string
  source?: string
  picture?: string
  thumbnails?: { data?: { uri?: string }[] }
  status?: { video_status?: string }
  length?: number
  created_time?: string
}

interface Paging {
  next?: string
  cursors?: { after?: string }
}

Deno.serve(instrument('manage-meta-assets', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await readBody(req)
    const ctx = await requireAgency(req, admin, { write: body.action === 'UPLOAD', workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)
    const act = body.accountId

    if (body.action === 'LIST') {
      const reqType = body.type ?? 'ALL'
      const limit = body.limit
      const cursors = body.cursors ?? {}

      const imagesReq = reqType === 'ALL' || reqType === 'IMAGE'
        ? graph<{ data?: MetaImage[]; paging?: Paging }>(token, `${act}/adimages`, {
          fields: 'hash,name,url,url_128,status,created_time',
          limit,
          after: cursors.images ?? undefined,
        })
        : Promise.resolve(null)
      // Falha nos vídeos não derruba a lista de imagens (como antes).
      const videosReq = reqType === 'ALL' || reqType === 'VIDEO'
        ? graph<{ data?: MetaVideo[]; paging?: Paging }>(token, `${act}/advideos`, {
          fields: 'id,title,source,picture,thumbnails,status,length,created_time',
          limit,
          after: cursors.videos ?? undefined,
        }).catch((err) => {
          console.error('[manage-meta-assets] vídeos falharam:', err instanceof Error ? err.message : String(err))
          return null
        })
        : Promise.resolve(null)
      const [images, videos] = await Promise.all([imagesReq, videosReq])

      const normalizedVideos = (videos?.data ?? []).map((vid) => {
        const thumbs = vid.thumbnails?.data ?? []
        return {
          id: vid.id,
          type: 'VIDEO',
          name: vid.title || `Video ${vid.id}`,
          url: vid.source,
          thumbnail: thumbs[thumbs.length - 1]?.uri || vid.picture,
          hash: null,
          status: vid.status?.video_status || 'READY',
          duration: vid.length,
          created_time: vid.created_time,
        }
      })
      // Imagem que é miniatura de vídeo é duplicata: sai da lista.
      const videoThumbs = new Set(normalizedVideos.map((v) => v.thumbnail).filter(Boolean))
      const normalizedImages = (images?.data ?? [])
        .map((img) => ({
          id: img.hash,
          type: 'IMAGE',
          name: img.name || img.hash,
          url: img.url,
          thumbnail: img.url_128 || img.url,
          hash: img.hash,
          status: (typeof img.status === 'object' ? img.status?.status : undefined) || 'ACTIVE',
          created_time: img.created_time,
        }))
        .filter((img) => !videoThumbs.has(img.url) && !videoThumbs.has(img.thumbnail))

      let allAssets = [...normalizedImages, ...normalizedVideos].sort((a, b) => {
        const da = a.created_time ? new Date(a.created_time).getTime() : 0
        const db = b.created_time ? new Date(b.created_time).getTime() : 0
        return db - da
      })
      // Com ALL vêm `limit` de cada tipo: corta no total.
      const hasMoreAfterSlice = allAssets.length > limit
      if (reqType === 'ALL' && hasMoreAfterSlice) allAssets = allAssets.slice(0, limit)

      return jsonResponse({
        data: allAssets,
        paging: {
          cursors: {
            images: images?.paging?.cursors?.after || null,
            videos: videos?.paging?.cursors?.after || null,
          },
          next: !!(images?.paging?.next || videos?.paging?.next || hasMoreAfterSlice),
        },
      })
    }

    if (body.action === 'UPLOAD') {
      if (!body.fileData) throw new HttpError(400, 'Arquivo ausente para upload.')
      const json = await graph<{ images?: Record<string, { hash: string; url: string }> }>(token, `${act}/adimages`, undefined, {
        method: 'POST',
        body: { bytes: body.fileData, ...(body.fileName ? { name: body.fileName } : {}) },
        timeoutMs: 120_000,
      })
      const imageData = Object.values(json.images ?? {})[0]
      if (!imageData) throw new HttpError(502, 'A Meta não devolveu a imagem enviada.')
      return jsonResponse({
        success: true,
        data: { id: imageData.hash, hash: imageData.hash, url: imageData.url, name: body.fileName || imageData.hash },
      })
    }

    if (body.action === 'getAdIdentities') {
      // Token de página nunca é pedido nem devolvido.
      const pages = await graph<{ data?: { id: string; name?: string; picture?: { data?: { url?: string } } }[] }>(
        token,
        'me/accounts',
        { fields: 'id,name,picture' },
      )
      return jsonResponse({
        pages: (pages.data ?? []).map((p) => ({ id: p.id, name: p.name, picture: p.picture?.data?.url })),
      })
    }

    const pixels = await graph<{ data?: { id: string; name?: string }[] }>(token, `${act}/adspixels`, {
      fields: 'id,name,code,last_fired_time',
    })
    return jsonResponse({ pixels: (pixels.data ?? []).map((p) => ({ id: p.id, name: p.name })) })
  } catch (err) {
    return errorResponse(err, 'manage-meta-assets')
  }
}))
