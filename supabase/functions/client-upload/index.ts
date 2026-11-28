// Edge function: client-upload
// Endpoint público (sem JWT) usado pela página /upload/<token>. Quem autoriza
// é o token do link criado pela agência, não o usuário.
// Actions:
//   - INFO: retorna metadados do link
//   - UPLOAD: recebe arquivo -> Storage (backup) -> Meta Ads (biblioteca) -> client_uploads + asset_folder_items
// Token da Meta: o do perfil dono da conta do link, no workspace da loja do
// link (_shared/meta.ts). A conta precisa estar entre as contas da loja.
// Adoptado do Leverads.AI 2026-05-19.
import { instrument } from '../_shared/logger.ts'
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  getStoreAccounts,
  graph,
  graphFetch,
  handleCors,
  HttpError,
  jsonResponse,
  META_API_VERSION,
  normalizeActId,
} from '../_shared/meta.ts'

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'])
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'video/x-msvideo'])
const ALLOWED_MIMES = new Set([...ALLOWED_IMAGE_MIMES, ...ALLOWED_VIDEO_MIMES])

interface UploadLink {
  id: string
  user_id: string | null
  account_id: string | null
  target_folder_id: string | null
  name: string | null
  is_active: boolean
  expires_at: string | null
  max_file_size_mb: number
  agency_client_id: string | null
}

interface MetaAsset {
  metaAssetId: string
  metaAssetUrl: string | null
}

// deno-lint-ignore no-explicit-any
async function getLink(supabase: SupabaseClient<any, any, any>, token: string): Promise<UploadLink | null> {
  const { data, error } = await supabase
    .from('client_upload_links')
    .select('id, user_id, account_id, target_folder_id, name, is_active, expires_at, max_file_size_mb, agency_client_id')
    .eq('token', token)
    .maybeSingle<UploadLink>()
  if (error) {
    console.error('[client-upload] falha ao ler o link:', error.message)
    throw new HttpError(500, 'Não foi possível validar o link.')
  }
  if (!data || !data.is_active) return null
  if (data.expires_at && new Date(data.expires_at) <= new Date()) return null
  return data
}

/** Token da conta do link, no workspace da loja do link. Sem loja ou conta fora da loja: 409. */
async function resolveLinkToken(admin: SupabaseClient, link: UploadLink): Promise<{ token: string; actId: string }> {
  if (!link.agency_client_id || !link.account_id) {
    throw new HttpError(409, 'Link sem loja ou conta de anúncio. Avise sua agência.')
  }
  const actId = normalizeActId(link.account_id)
  const store = await getStoreAccounts(admin, link.agency_client_id)
  if (!store.accounts.includes(actId)) {
    throw new HttpError(409, 'A conta de anúncio deste link não está vinculada à loja. Avise sua agência.')
  }
  const { token } = await getAccountToken(admin, store.workspaceId, actId)
  return { token, actId }
}

async function uploadImageToMeta(token: string, actId: string, base64: string, fileName: string): Promise<MetaAsset> {
  const json = await graph<{ images?: Record<string, { hash: string; url: string }> }>(
    token,
    `${actId}/adimages`,
    undefined,
    { method: 'POST', body: { bytes: base64, name: fileName }, timeoutMs: 120_000 },
  )
  const first = Object.values(json.images ?? {})[0]
  if (!first) throw new HttpError(502, 'A Meta não devolveu a imagem enviada.')
  return { metaAssetId: first.hash, metaAssetUrl: first.url }
}

// Vídeo precisa de multipart, que o graph() (JSON) não cobre. graphFetch põe o
// token só no header Authorization, nunca na URL nem no corpo.
async function uploadVideoToMeta(token: string, actId: string, file: File): Promise<MetaAsset> {
  const fd = new FormData()
  fd.append('source', file, file.name)
  if (file.name) fd.append('name', file.name)
  let res: Response
  try {
    res = await graphFetch(token, `https://graph.facebook.com/${META_API_VERSION}/${actId}/advideos`, {
      method: 'POST',
      body: fd,
      signal: AbortSignal.timeout(300_000),
    })
  } catch {
    throw new HttpError(504, 'A Meta demorou demais para receber o vídeo.')
  }
  const json = await res.json().catch(() => ({})) as { id?: string; error?: { message?: string; code?: number } }
  if (!res.ok || json.error) {
    if (json.error?.code === 190 || json.error?.code === 102) {
      throw new HttpError(409, 'O acesso do perfil do Facebook da agência expirou. Avise sua agência.')
    }
    throw new HttpError(502, `Erro da Meta ao enviar o vídeo: ${json.error?.message ?? `HTTP ${res.status}`}`)
  }
  if (!json.id) throw new HttpError(502, 'A Meta não devolveu o vídeo enviado.')
  return { metaAssetId: json.id, metaAssetUrl: null }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

Deno.serve(instrument('client-upload', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  const admin = createAdminClient()
  // As tabelas do link de upload continuam no schema 'ads' (fora do escopo desta mudança).
  const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
    db: { schema: 'ads' },
    auth: { persistSession: false },
  })

  try {
    const url = new URL(req.url)
    const action = (url.searchParams.get('action') || '').toUpperCase()
    const token = url.searchParams.get('token') || ''
    if (!token) return jsonResponse({ error: 'token obrigatório.' }, 400)

    const link = await getLink(supabase, token)
    if (!link) return jsonResponse({ error: 'Link inválido, inativo ou expirado.' }, 404)

    if (req.method === 'GET' && action === 'INFO') {
      let clientName: string | null = null
      if (link.agency_client_id) {
        const { data: client } = await admin.from('agency_clients').select('name').eq('id', link.agency_client_id).maybeSingle()
        clientName = client?.name ?? null
      }
      return jsonResponse({
        name: link.name,
        clientName,
        maxFileSizeMb: link.max_file_size_mb,
        allowedMimes: Array.from(ALLOWED_MIMES),
      })
    }

    if (req.method === 'POST' && action === 'UPLOAD') {
      const contentType = req.headers.get('content-type') || ''
      if (!contentType.includes('multipart/form-data')) return jsonResponse({ error: 'Use multipart/form-data.' }, 400)

      const formData = await req.formData()
      const file = formData.get('file')
      const message = formData.get('message')
      const clientMessage = typeof message === 'string' ? message : null
      if (!(file instanceof File)) return jsonResponse({ error: 'Arquivo ausente.' }, 400)
      if (!ALLOWED_MIMES.has(file.type)) return jsonResponse({ error: `Formato não suportado: ${file.type}.` }, 400)
      if (file.size > link.max_file_size_mb * 1024 * 1024) {
        return jsonResponse({ error: `Arquivo maior que ${link.max_file_size_mb}MB.` }, 400)
      }

      // Resolve o token antes de gravar qualquer coisa no Storage.
      const { token: metaToken, actId } = await resolveLinkToken(admin, link)

      const bytes = new Uint8Array(await file.arrayBuffer())
      const safeName = file.name.replace(/[^\w.\-]/g, '_').slice(0, 80)
      const storagePath = `${token}/${crypto.randomUUID()}-${safeName}`
      const { error: storageErr } = await supabase.storage
        .from('client-uploads')
        .upload(storagePath, bytes, { contentType: file.type, upsert: false })
      if (storageErr) console.warn('[client-upload] Storage falhou (seguindo mesmo assim):', storageErr.message)

      const fileIsVideo = ALLOWED_VIDEO_MIMES.has(file.type)
      const assetType = fileIsVideo ? 'VIDEO' : 'IMAGE'
      let metaAsset: MetaAsset
      try {
        metaAsset = fileIsVideo
          ? await uploadVideoToMeta(metaToken, actId, file)
          : await uploadImageToMeta(metaToken, actId, toBase64(bytes), file.name)
      } catch (e) {
        if (!storageErr) await supabase.storage.from('client-uploads').remove([storagePath]).catch(() => null)
        throw e
      }

      const { data: inserted, error: insertError } = await supabase
        .from('client_uploads')
        .insert({
          link_id: link.id,
          user_id: link.user_id,
          account_id: link.account_id,
          file_name: file.name,
          file_size: file.size,
          mime_type: file.type,
          asset_type: assetType,
          storage_path: storageErr ? 'direct' : storagePath,
          client_message: clientMessage,
          folder_id: link.target_folder_id,
          status: 'accepted',
          meta_asset_id: metaAsset.metaAssetId,
          meta_asset_url: metaAsset.metaAssetUrl,
          reviewed_at: new Date().toISOString(),
        })
        .select('id, file_name, status, uploaded_at')
        .single()
      if (insertError) return jsonResponse({ error: 'Falha ao registrar o upload (o envio à Meta deu certo).' }, 500)

      if (link.target_folder_id) {
        const { error: linkErr } = await supabase.from('asset_folder_items').insert({
          folder_id: link.target_folder_id,
          asset_id: metaAsset.metaAssetId,
          asset_type: assetType,
          user_id: link.user_id,
        })
        if (linkErr) console.warn('[client-upload] falha ao ligar o arquivo à pasta:', linkErr.message)
      }

      return jsonResponse({ success: true, upload: inserted })
    }

    return jsonResponse({ error: 'Action inválida. Use INFO ou UPLOAD.' }, 400)
  } catch (err) {
    return errorResponse(err, 'client-upload')
  }
}))
