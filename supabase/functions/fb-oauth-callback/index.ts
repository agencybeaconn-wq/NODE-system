// fb-oauth-callback: retorno do dialog do Facebook (sem JWT; quem chama é o Facebook).
//
// Segurança:
// - Só aceita `state` assinado pelo meta-oauth-start (HMAC + validade de 5 min),
//   e uma vez só: o nonce é consumido em meta_oauth_states.
// - Redireciona SEMPRE para a URL fixa do app (APP_URL/VITE_APP_URL do env ou
//   https://agencynode.online) + /connections?meta=success|error. Nada do
//   state ou da query decide o destino.
// - A mensagem de erro volta como código fixo (`motivo`), nunca como texto
//   vindo do Facebook, para a tela não exibir conteúdo de terceiros.
// - Token nunca é logado nem vai para a URL de retorno.
// - Só funciona com META_OAUTH_ENABLED='true' (padrão desligado): sem isso volta
//   para a tela de conexões com motivo 'desativado', sem consumir state, sem
//   trocar code por token e sem chamar a Graph.

import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  HttpError,
  assertAgencyMember,
  type OAuthState,
  META_API_VERSION,
  createAdminClient,
  graph,
  isMetaOAuthEnabled,
  syncConnectionAccounts,
  verifyOAuthState,
} from '../_shared/meta.ts'

// `code` do Facebook: só caracteres seguros, tamanho limitado.
const codeSchema = z.string().regex(/^[A-Za-z0-9_-]+$/).min(1).max(2048)

const tokenRespSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
})

const meSchema = z.object({ id: z.string().regex(/^\d+$/), name: z.string().optional() })

// Códigos que a tela de Conexões traduz em mensagem PT-BR.
type Motivo =
  | 'desativado'
  | 'cancelado'
  | 'link_invalido'
  | 'config'
  | 'codigo_invalido'
  | 'troca_token'
  | 'perfil'
  | 'sem_acesso'
  | 'limite'
  | 'salvar'
  | 'interno'

/** Origem fixa do app. Só https; qualquer valor estranho cai no domínio oficial. */
function appOrigin(): string {
  const fallback = 'https://agencynode.online'
  const raw = Deno.env.get('APP_URL') ?? Deno.env.get('VITE_APP_URL')
  if (!raw) return fallback
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' ? u.origin : fallback
  } catch {
    return fallback
  }
}

function redirect(params: Record<string, string | number>): Response {
  const url = new URL('/connections', appOrigin())
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v))
  return Response.redirect(url.toString(), 302)
}

const falha = (motivo: Motivo) => redirect({ meta: 'error', motivo })

/** Troca na Graph (code -> token curto, token curto -> token longo). Sem token em log. */
async function exchangeToken(params: Record<string, string>): Promise<z.infer<typeof tokenRespSchema>> {
  const url = new URL(`https://graph.facebook.com/${META_API_VERSION}/oauth/access_token`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  let res: Response
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
  } catch {
    throw new HttpError(504, 'A Meta não respondeu à troca de token.')
  }
  const json = await res.json().catch(() => null) as { error?: { code?: number; message?: string } } | null
  if (!res.ok || !json || json.error) {
    console.error('[fb-oauth-callback] troca de token recusada pela Meta, código:', json?.error?.code ?? res.status)
    throw new HttpError(502, 'A Meta recusou a troca de token.')
  }
  const parsed = tokenRespSchema.safeParse(json)
  if (!parsed.success) throw new HttpError(502, 'Resposta inesperada da Meta na troca de token.')
  return parsed.data
}

Deno.serve(instrument('fb-oauth-callback', async (req: Request) => {
  try {
    // Trava do OAuth: desligado por padrão, antes de ler qualquer parâmetro.
    if (!isMetaOAuthEnabled()) return falha('desativado')

    const q = new URL(req.url).searchParams

    // Usuário cancelou ou o Facebook devolveu erro: não detalha o texto deles.
    if (q.get('error')) return falha('cancelado')

    const admin = createAdminClient()

    // Valida o state e consome o nonce (uso único) antes de qualquer outra coisa.
    let state: OAuthState
    try {
      state = await verifyOAuthState(admin, q.get('state'))
    } catch (err) {
      return falha(err instanceof HttpError && err.status === 400 ? 'link_invalido' : 'interno')
    }

    const code = codeSchema.safeParse(q.get('code'))
    if (!code.success) return falha('codigo_invalido')

    const appId = Deno.env.get('FB_APP_ID') ?? Deno.env.get('VITE_FB_APP_ID')
    const appSecret = Deno.env.get('FB_APP_SECRET')
    const supabaseUrl = Deno.env.get('SUPABASE_URL')
    if (!appId || !appSecret || !supabaseUrl) {
      console.error('[fb-oauth-callback] FB_APP_ID/FB_APP_SECRET/SUPABASE_URL ausente no ambiente')
      return falha('config')
    }

    // Confere de novo que quem iniciou ainda é da agência e pode alterar
    // integrações (o state vale 5 min).
    try {
      await assertAgencyMember(admin, state.uid, state.ws, { write: true })
    } catch (err) {
      return falha(err instanceof HttpError && err.status === 403 ? 'sem_acesso' : 'interno')
    }

    // 1. code -> token curto -> token longo (se a troca longa falhar, segue com o curto).
    let tokenData: z.infer<typeof tokenRespSchema>
    try {
      tokenData = await exchangeToken({
        client_id: appId,
        client_secret: appSecret,
        redirect_uri: `${supabaseUrl}/functions/v1/fb-oauth-callback`,
        code: code.data,
      })
    } catch {
      return falha('troca_token')
    }
    try {
      tokenData = await exchangeToken({
        grant_type: 'fb_exchange_token',
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: tokenData.access_token,
      })
    } catch {
      console.warn('[fb-oauth-callback] token longo indisponível; usando o token curto')
    }
    const token = tokenData.access_token
    // Sem expires_in a Meta indica token sem prazo; nesse caso grava nulo.
    const expiresAt = tokenData.expires_in ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString() : null

    // 2. Quem é o perfil.
    let me: z.infer<typeof meSchema>
    try {
      me = meSchema.parse(await graph(token, 'me', { fields: 'id,name' }))
    } catch {
      return falha('perfil')
    }
    const nome = me.name?.trim() || 'Perfil do Facebook'

    // 3. Limite de perfis conectados do workspace (reconectar o mesmo perfil sempre pode).
    const [ws, conns] = await Promise.all([
      admin.from('workspaces').select('max_fb_profiles').eq('id', state.ws).maybeSingle(),
      admin.from('fb_connections').select('id, fb_user_id, status, is_patriarch').eq('workspace_id', state.ws),
    ])
    if (ws.error || conns.error || !ws.data) {
      console.error('[fb-oauth-callback] falha ao ler workspace/perfis:', ws.error?.message ?? conns.error?.message ?? 'workspace ausente')
      return falha('salvar')
    }
    const lista = (conns.data ?? []) as { id: string; fb_user_id: string | null; status: string | null; is_patriarch: boolean | null }[]
    const atual = lista.find((c) => c.fb_user_id === me.id)
    const conectados = lista.filter((c) => c.status === 'connected' && c.fb_user_id !== me.id).length
    const limite = (ws.data as { max_fb_profiles: number | null }).max_fb_profiles ?? 10
    if (atual?.status !== 'connected' && conectados >= limite) return falha('limite')

    // 4. Upsert do perfil por (workspace_id, fb_user_id): reconectar atualiza, não duplica.
    const { data: saved, error: upErr } = await admin
      .from('fb_connections')
      .upsert({
        workspace_id: state.ws,
        fb_user_id: me.id,
        user_id: state.uid,
        name: nome,
        profile_name: nome,
        access_token: token,
        status: 'connected',
        expires_at: expiresAt,
      }, { onConflict: 'workspace_id,fb_user_id' })
      .select('id')
      .maybeSingle<{ id: string }>()
    if (upErr || !saved) {
      console.error('[fb-oauth-callback] falha ao salvar perfil:', upErr?.message ?? 'sem retorno')
      return falha('salvar')
    }

    // 5. Primeiro perfil (ou workspace sem padrão) vira o padrão.
    if (!lista.some((c) => c.is_patriarch)) {
      const { error: padErr } = await admin.from('fb_connections').update({ is_patriarch: true }).eq('id', saved.id)
      // 23505 = outro retorno simultâneo já definiu o padrão (índice único parcial): ok.
      if (padErr && padErr.code !== '23505') console.warn('[fb-oauth-callback] não foi possível definir o perfil padrão:', padErr.message)
    }

    // 6. Descoberta das contas: falha aqui não derruba a conexão.
    try {
      const r = await syncConnectionAccounts(admin, state.ws, saved.id, token)
      return redirect({ meta: 'success', contas: r.found, novas: r.linked, descoberta: r.truncated ? 'parcial' : 'ok' })
    } catch (err) {
      console.error('[fb-oauth-callback] descoberta de contas falhou:', err instanceof Error ? err.message : String(err))
      return redirect({ meta: 'success', descoberta: 'falhou' })
    }
  } catch (err) {
    console.error('[fb-oauth-callback] erro inesperado:', err instanceof Error ? err.message : String(err))
    return falha('interno')
  }
}))
