// meta-oauth-start: inicia a conexão de um perfil do Facebook ao workspace.
//
// JWT obrigatório e só para a equipe da agência (role 'restricted' não conecta).
// Devolve a URL do dialog do Facebook com um `state` assinado (workspace +
// usuário + validade de 5 min + nonce de uso único gravado em meta_oauth_states).
// O fb-oauth-callback só aceita esse state, uma vez só, e redireciona sempre
// para a URL fixa do app, nunca para algo vindo do front.
//
// Só funciona com META_OAUTH_ENABLED='true' (padrão desligado: responde 503). A
// conexão oficial é por token do app: meta-connections, ação connect_token.

import { LOGGED_HEADER, instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  HttpError,
  META_API_VERSION,
  createAdminClient,
  errorResponse,
  handleCors,
  isMetaOAuthEnabled,
  jsonResponse,
  metaZ,
  requireAgency,
  signOAuthState,
} from '../_shared/meta.ts'

// Permissões pedidas ao Facebook (anúncios, BMs, páginas/comentários e catálogo).
const SCOPES = [
  'ads_management',
  'ads_read',
  'business_management',
  'pages_read_engagement',
  'pages_manage_engagement',
  'pages_show_list',
  'pages_read_user_content',
  'catalog_management',
].join(',')

const bodySchema = z.object({ workspace_id: metaZ.uuid.optional() }).strict()

Deno.serve(instrument('meta-oauth-start', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST.')
    // Trava do OAuth: desligado por padrão, antes de gerar state ou montar o dialog.
    // É estado de configuração, não falha: o LOGGED_HEADER impede o instrument de
    // gravar esse 503 em system_logs e disparar alerta a cada chamada.
    if (!isMetaOAuthEnabled()) {
      const res = errorResponse(new HttpError(503, 'Login pelo Facebook desativado neste ambiente. Use a conexão por token do app.'))
      res.headers.set(LOGGED_HEADER, '1')
      return res
    }

    // Body é opcional: sem body, vale o único workspace da pessoa.
    const raw = await req.text()
    let json: unknown = {}
    if (raw.trim()) {
      try {
        json = JSON.parse(raw)
      } catch {
        throw new HttpError(400, 'Corpo da requisição precisa ser JSON válido.')
      }
    }
    const parsed = bodySchema.safeParse(json)
    if (!parsed.success) throw new HttpError(400, 'Dados inválidos na requisição.', parsed.error.flatten())

    const admin = createAdminClient()
    const ctx = await requireAgency(req, admin, { write: true, workspaceId: parsed.data.workspace_id ?? null })

    const appId = Deno.env.get('FB_APP_ID') ?? Deno.env.get('VITE_FB_APP_ID')
    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    if (!appId || !supabaseUrl) throw new HttpError(500, 'Integração com o Facebook não configurada no servidor.')

    const state = await signOAuthState(admin, ctx.workspaceId, ctx.userId)
    const dialog = new URL(`https://www.facebook.com/${META_API_VERSION}/dialog/oauth`)
    dialog.searchParams.set('client_id', appId)
    dialog.searchParams.set('redirect_uri', `${supabaseUrl}/functions/v1/fb-oauth-callback`)
    dialog.searchParams.set('response_type', 'code')
    dialog.searchParams.set('scope', SCOPES)
    dialog.searchParams.set('state', state)

    return jsonResponse({ url: dialog.toString() })
  } catch (err) {
    return errorResponse(err, 'meta-oauth-start')
  }
}))
