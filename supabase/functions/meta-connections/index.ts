// meta-connections: gestão dos perfis do Facebook do workspace (multi-BM).
//
// JWT obrigatório, só equipe da agência. Ações (Zod discriminatedUnion):
// - list          perfis SEM token + nº de contas e BMs de cada um (leitura)
// - refresh       redescobre as contas de um perfil (ou de todos os conectados)
// - disconnect    status 'disconnected', zera o token e solta as contas do perfil
// - set_default   define o perfil padrão (is_patriarch) do workspace
// - connect_token conecta o app da Meta por token de usuário do sistema do BM
// Escritas exigem role diferente de 'restricted'. As três ações que mexem na
// credencial (connect_token, disconnect, set_default) são só de owner/admin; o
// connect_token aceita também service role com workspace_id. Token nunca sai daqui.

import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  HttpError,
  MetaGraphError,
  createAdminClient,
  errorResponse,
  graph,
  handleCors,
  isServiceRoleRequest,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
  syncConnectionAccounts,
  type AgencyRole,
  type GraphParams,
  type SyncAccountsResult,
} from '../_shared/meta.ts'

const ws = metaZ.uuid.optional()

// Token de usuário do sistema: só caracteres de token da Meta e tamanho limitado.
// As mensagens do schema nunca repetem o valor recebido.
const tokenSchema = z
  .string()
  .trim()
  .min(40, 'Token curto demais.')
  .max(600, 'Token longo demais.')
  .regex(/^[A-Za-z0-9_\-|]+$/, 'Token com caracteres inválidos.')

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), workspace_id: ws }).strict(),
  z.object({ action: z.literal('refresh'), workspace_id: ws, connection_id: metaZ.uuid.optional() }).strict(),
  z.object({ action: z.literal('disconnect'), workspace_id: ws, connection_id: metaZ.uuid }).strict(),
  z.object({ action: z.literal('set_default'), workspace_id: ws, connection_id: metaZ.uuid }).strict(),
  z.object({ action: z.literal('connect_token'), workspace_id: ws, token: tokenSchema }).strict(),
])

interface ConnPublic {
  id: string
  name: string | null
  profile_name: string | null
  fb_user_id: string | null
  status: string | null
  expires_at: string | null
  is_patriarch: boolean | null
  created_at: string | null
}

interface ConnWithToken extends ConnPublic {
  access_token: string | null
}

const PUBLIC_COLS = 'id, name, profile_name, fb_user_id, status, expires_at, is_patriarch, created_at'

function isExpired(expiresAt: string | null): boolean {
  return !!expiresAt && new Date(expiresAt).getTime() <= Date.now()
}

function dbFail(msg: string, err: { message: string } | null): never {
  console.error(`[meta-connections] ${msg}:`, err?.message ?? 'sem detalhe')
  throw new HttpError(500, 'Não foi possível acessar os perfis do Facebook. Tente de novo.')
}

/** Perfil do workspace (com token, só para uso interno). 404 se for de outro workspace. */
async function loadConnection(admin: SupabaseClient, workspaceId: string, id: string): Promise<ConnWithToken> {
  const { data, error } = await admin
    .from('fb_connections')
    .select(`${PUBLIC_COLS}, access_token`)
    .eq('workspace_id', workspaceId)
    .eq('id', id)
    .maybeSingle<ConnWithToken>()
  if (error) dbFail('falha ao ler perfil', error)
  if (!data) throw new HttpError(404, 'Perfil do Facebook não encontrado neste workspace.')
  return data
}

function isUsable(c: ConnWithToken): boolean {
  return c.status === 'connected' && !!c.access_token && !isExpired(c.expires_at)
}

// ─────────────────────────── ações ───────────────────────────

type AccountSummaryRow = { connection_id: string | null; business_id: string | null; business_name: string | null }

// O PostgREST corta cada leitura em 1000 linhas: lê em páginas (mesmo teto do meta-client-accounts).
const ACCOUNTS_PAGE = 1000
const MAX_ACCOUNTS = 5000

async function loadAccountSummaries(admin: SupabaseClient, workspaceId: string): Promise<AccountSummaryRow[]> {
  const rows: AccountSummaryRow[] = []
  for (let from = 0; from < MAX_ACCOUNTS; from += ACCOUNTS_PAGE) {
    const { data, error } = await admin
      .from('ad_accounts')
      .select('connection_id, business_id, business_name')
      .eq('workspace_id', workspaceId)
      .order('account_id', { ascending: true })
      .range(from, from + ACCOUNTS_PAGE - 1)
    if (error) dbFail('falha ao ler contas', error)
    rows.push(...((data ?? []) as AccountSummaryRow[]))
    if (!data || data.length < ACCOUNTS_PAGE) break
  }
  return rows
}

async function list(admin: SupabaseClient, workspaceId: string) {
  const [wsRes, connRes, accRows] = await Promise.all([
    admin.from('workspaces').select('max_fb_profiles').eq('id', workspaceId).maybeSingle<{ max_fb_profiles: number | null }>(),
    admin.from('fb_connections').select(PUBLIC_COLS).eq('workspace_id', workspaceId).order('created_at', { ascending: true }),
    loadAccountSummaries(admin, workspaceId),
  ])
  if (wsRes.error) dbFail('falha ao ler workspace', wsRes.error)
  if (connRes.error) dbFail('falha ao ler perfis', connRes.error)

  type Bm = { id: string | null; name: string | null; accounts: number }
  const porPerfil = new Map<string, { accounts: number; bms: Map<string, Bm> }>()
  let semPerfil = 0
  for (const a of accRows) {
    if (!a.connection_id) {
      semPerfil++
      continue
    }
    const p = porPerfil.get(a.connection_id) ?? { accounts: 0, bms: new Map<string, Bm>() }
    p.accounts++
    const chave = a.business_id ?? 'sem-bm'
    const bm = p.bms.get(chave) ?? { id: a.business_id, name: a.business_name, accounts: 0 }
    bm.accounts++
    p.bms.set(chave, bm)
    porPerfil.set(a.connection_id, p)
  }

  const profiles = ((connRes.data ?? []) as ConnPublic[]).map((c) => {
    const p = porPerfil.get(c.id)
    return {
      id: c.id,
      name: c.profile_name || c.name || 'Perfil do Facebook',
      fb_user_id: c.fb_user_id,
      // reauth_required = a Meta recusou o token (sync): para a tela é o mesmo que expirado.
      status: c.status === 'reauth_required' || (c.status === 'connected' && isExpired(c.expires_at))
        ? 'expired'
        : c.status === 'connected' ? 'connected' : 'disconnected',
      expires_at: c.expires_at,
      is_default: !!c.is_patriarch,
      created_at: c.created_at,
      accounts: p?.accounts ?? 0,
      businesses: p ? [...p.bms.values()].sort((a, b) => b.accounts - a.accounts) : [],
    }
  })

  return {
    profiles,
    max_profiles: wsRes.data?.max_fb_profiles ?? 10,
    connected_count: profiles.filter((p) => p.status === 'connected').length,
    accounts_without_profile: semPerfil,
  }
}

type RefreshItem = { connection_id: string; name: string; ok: true; result: SyncAccountsResult } | { connection_id: string; name: string; ok: false; error: string }

async function refreshOne(admin: SupabaseClient, workspaceId: string, c: ConnWithToken): Promise<RefreshItem> {
  const name = c.profile_name || c.name || 'Perfil do Facebook'
  try {
    const result = await syncConnectionAccounts(admin, workspaceId, c.id, c.access_token!)
    return { connection_id: c.id, name, ok: true, result }
  } catch (err) {
    const msg = err instanceof HttpError ? err.message : 'Falha ao atualizar as contas deste perfil.'
    if (!(err instanceof HttpError)) console.error('[meta-connections] refresh falhou:', err instanceof Error ? err.message : String(err))
    return { connection_id: c.id, name, ok: false, error: msg }
  }
}

async function refresh(admin: SupabaseClient, workspaceId: string, connectionId?: string) {
  if (connectionId) {
    const c = await loadConnection(admin, workspaceId, connectionId)
    if (!isUsable(c)) throw new HttpError(409, 'Este perfil está desconectado ou expirou. Reconecte o perfil antes de atualizar.')
    // Perfil único: erro da Meta (ex.: token revogado -> 409 pedindo reconexão) sobe direto.
    const result = await syncConnectionAccounts(admin, workspaceId, c.id, c.access_token!)
    return { results: [{ connection_id: c.id, name: c.profile_name || c.name || 'Perfil do Facebook', ok: true, result }] }
  }

  // Sem connection_id: todos os perfis conectados, um de cada vez (um erro não para os outros).
  const { data, error } = await admin
    .from('fb_connections')
    .select(`${PUBLIC_COLS}, access_token`)
    .eq('workspace_id', workspaceId)
    .eq('status', 'connected')
    .order('is_patriarch', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: true })
    .limit(50)
  if (error) dbFail('falha ao ler perfis', error)
  const usaveis = ((data ?? []) as ConnWithToken[]).filter(isUsable)
  if (usaveis.length === 0) throw new HttpError(409, 'Nenhum perfil do Facebook conectado neste workspace. Conecte um perfil primeiro.')

  const results: RefreshItem[] = []
  for (const c of usaveis) results.push(await refreshOne(admin, workspaceId, c))
  return { results }
}

async function disconnect(admin: SupabaseClient, workspaceId: string, connectionId: string) {
  const c = await loadConnection(admin, workspaceId, connectionId)

  // 1. Zera token e padrão antes de qualquer outra coisa (se o resto falhar, o token já saiu).
  const { error: upErr } = await admin
    .from('fb_connections')
    .update({ status: 'disconnected', access_token: null, is_patriarch: false })
    .eq('workspace_id', workspaceId)
    .eq('id', connectionId)
  if (upErr) dbFail('falha ao desconectar perfil', upErr)

  // 2. Solta as contas deste perfil. Elas voltam a ter perfil no próximo refresh
  //    de outro perfil conectado que também as enxergue.
  const { data: soltas, error: accErr } = await admin
    .from('ad_accounts')
    .update({ connection_id: null })
    .eq('workspace_id', workspaceId)
    .eq('connection_id', connectionId)
    .select('account_id')
  if (accErr) dbFail('falha ao soltar contas do perfil', accErr)

  // 3. Se era o padrão, promove o conectado mais antigo e válido.
  let novoPadrao: string | null = null
  if (c.is_patriarch) {
    const { data: outros, error: oErr } = await admin
      .from('fb_connections')
      .select('id, status, access_token, expires_at, profile_name, name')
      .eq('workspace_id', workspaceId)
      .eq('status', 'connected')
      .neq('id', connectionId)
      .order('created_at', { ascending: true })
      .limit(50)
    if (oErr) dbFail('falha ao ler perfis', oErr)
    const candidato = ((outros ?? []) as ConnWithToken[]).find(isUsable)
    if (candidato) {
      const { error: pErr } = await admin.from('fb_connections').update({ is_patriarch: true }).eq('id', candidato.id)
      if (pErr && pErr.code !== '23505') dbFail('falha ao definir novo perfil padrão', pErr)
      novoPadrao = candidato.id
    }
  }

  return { disconnected: connectionId, accounts_released: (soltas ?? []).length, new_default: novoPadrao }
}

async function setDefault(admin: SupabaseClient, workspaceId: string, connectionId: string) {
  const c = await loadConnection(admin, workspaceId, connectionId)
  if (!isUsable(c)) throw new HttpError(409, 'Só um perfil conectado e válido pode ser o padrão. Reconecte o perfil primeiro.')
  if (c.is_patriarch) return { default: connectionId }

  // Índice único parcial: primeiro zera o padrão atual, depois define o novo.
  const { error: zErr } = await admin
    .from('fb_connections')
    .update({ is_patriarch: false })
    .eq('workspace_id', workspaceId)
    .eq('is_patriarch', true)
  if (zErr) dbFail('falha ao zerar perfil padrão', zErr)

  const { error: sErr } = await admin
    .from('fb_connections')
    .update({ is_patriarch: true })
    .eq('workspace_id', workspaceId)
    .eq('id', connectionId)
  if (sErr) {
    if (sErr.code === '23505') throw new HttpError(409, 'Outro perfil acabou de ser definido como padrão. Atualize a tela e tente de novo.')
    dbFail('falha ao definir perfil padrão', sErr)
  }
  return { default: connectionId }
}

// ─────────────────────────── conexão por token do app ───────────────────────────

const meSchema = z.object({ id: z.string().regex(/^\d+$/), name: z.string().optional() })

/**
 * Conectar, desconectar e trocar o perfil padrão mexem na credencial que atende
 * todas as lojas do workspace: só dono ou administrador.
 */
function assertOwnerOrAdmin(role: AgencyRole): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new HttpError(403, 'Só o dono ou um administrador do workspace pode conectar, desconectar ou trocar o perfil padrão da Meta.')
  }
}

/**
 * Quem pode conectar por token: owner/admin da agência no workspace, ou service
 * role com workspace_id explícito. O segredo do X-Internal-Auth não vale aqui.
 */
async function authorizeConnectToken(
  req: Request,
  admin: SupabaseClient,
  workspaceId: string | undefined,
): Promise<{ workspaceId: string; userId: string | null }> {
  if (isServiceRoleRequest(req)) {
    if (!workspaceId) throw new HttpError(400, 'Informe workspace_id na chamada interna.')
    return { workspaceId, userId: null }
  }
  const ctx = await requireAgency(req, admin, { write: true, workspaceId: workspaceId ?? null })
  assertOwnerOrAdmin(ctx.role)
  return { workspaceId: ctx.workspaceId, userId: ctx.userId }
}

/**
 * Chamada à Graph para validar um token recém-colado. Erro de token aqui é dado
 * de entrada errado (400), não perfil a reconectar (409 do toMetaError).
 */
async function graphWithNewToken<T>(token: string, path: string, params: GraphParams): Promise<T> {
  try {
    return await graph<T>(token, path, params)
  } catch (err) {
    // 2500 = token que não é de usuário (ex.: token de app): não serve para conectar.
    if (err instanceof MetaGraphError && (err.isTokenError || err.metaCode === 2500)) {
      throw new HttpError(400, 'Token inválido ou revogado. Confira o token do usuário do sistema e tente de novo.')
    }
    // Defesa: texto vindo da Meta nunca devolve o token para o cliente.
    if (err instanceof HttpError && err.message.includes(token)) {
      throw new HttpError(502, 'A Meta recusou a validação do token.')
    }
    throw err
  }
}

// debug_token: expires_at em segundos desde 1970 (0 = token sem prazo).
const debugTokenSchema = z.object({ data: z.object({ expires_at: z.number().int().nonnegative() }) })

/**
 * Validade real do token: data ISO, null se não vence, undefined se a Meta não
 * informou (quem chama avisa). O debug_token recebe o token inspecionado como
 * parâmetro: ele vai no corpo (POST com method=GET), nunca na URL.
 */
async function readTokenExpiry(token: string): Promise<string | null | undefined> {
  try {
    const parsed = debugTokenSchema.safeParse(
      await graph(token, 'debug_token', { method: 'GET' }, { method: 'POST', body: { input_token: token } }),
    )
    if (!parsed.success) return undefined
    const exp = parsed.data.data.expires_at
    return exp === 0 ? null : new Date(exp * 1000).toISOString()
  } catch (err) {
    // Só o código: o texto da Meta não entra no log.
    console.warn('[meta-connections] validade do token indisponível, código:', err instanceof MetaGraphError ? err.metaCode : 'sem resposta')
    return undefined
  }
}

async function connectToken(admin: SupabaseClient, workspaceId: string, userId: string | null, token: string) {
  // 1. Workspace existe (na chamada interna ninguém conferiu ainda) e limite de perfis.
  const { data: wsRow, error: wsErr } = await admin
    .from('workspaces')
    .select('max_fb_profiles')
    .eq('id', workspaceId)
    .maybeSingle<{ max_fb_profiles: number | null }>()
  if (wsErr) dbFail('falha ao ler workspace', wsErr)
  if (!wsRow) throw new HttpError(404, 'Workspace não encontrado.')

  // 2. De quem é o token e o que ele pode fazer.
  const meParsed = meSchema.safeParse(await graphWithNewToken(token, 'me', { fields: 'id,name' }))
  if (!meParsed.success) throw new HttpError(502, 'Resposta inesperada da Meta ao validar o token.')
  const me = meParsed.data
  const nome = me.name?.trim() || 'Perfil do Facebook'

  const perms = await graphWithNewToken<{ data?: { permission?: string; status?: string }[] }>(
    token, 'me/permissions', { limit: 200 },
  )
  if (!(perms.data ?? []).some((p) => p.permission === 'ads_read' && p.status === 'granted')) {
    throw new HttpError(400, 'O token não tem a permissão ads_read. Gere o token do usuário do sistema com ads_read (e ads_management para criar e editar campanhas).')
  }

  // Token com prazo (60 dias no Business Manager, horas no token pessoal) entra com
  // a data real: é ela que alimenta o aviso de vencimento e o isExpired().
  const avisos: string[] = []
  const validade = await readTokenExpiry(token)
  if (validade === undefined) {
    avisos.push('Não deu para confirmar a validade do token. Confira no Business Manager se ele foi gerado com validade "Nunca".')
  } else if (validade) {
    const dia = new Date(validade).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
    avisos.push(`Este token vence em ${dia}. Gere o token do usuário do sistema com validade "Nunca" para a conexão não parar nessa data.`)
  }

  // 3. Mesmo limite do login pelo Facebook (reconectar o mesmo perfil sempre pode).
  const { data: connRows, error: connErr } = await admin
    .from('fb_connections')
    .select('id, fb_user_id, status, expires_at, is_patriarch')
    .eq('workspace_id', workspaceId)
  if (connErr) dbFail('falha ao ler perfis', connErr)
  const lista = (connRows ?? []) as Pick<ConnPublic, 'id' | 'fb_user_id' | 'status' | 'expires_at' | 'is_patriarch'>[]
  const atual = lista.find((c) => c.fb_user_id === me.id)
  const outrosConectados = lista.filter((c) => c.status === 'connected' && c.fb_user_id !== me.id).length
  if (atual?.status !== 'connected' && outrosConectados >= (wsRow.max_fb_profiles ?? 10)) {
    throw new HttpError(409, 'O limite de perfis conectados deste workspace foi atingido. Desconecte um perfil antes.')
  }

  // 4. Upsert por (workspace_id, fb_user_id): reconectar atualiza, não duplica.
  //    expires_at é a validade lida da Meta (nulo = sem prazo ou não informada). Na chamada
  //    interna o user_id não entra no payload: perfil novo nasce nulo, o existente mantém quem conectou.
  const { data: saved, error: upErr } = await admin
    .from('fb_connections')
    .upsert({
      workspace_id: workspaceId,
      fb_user_id: me.id,
      ...(userId ? { user_id: userId } : {}),
      name: nome,
      profile_name: nome,
      access_token: token,
      status: 'connected',
      expires_at: validade ?? null,
    }, { onConflict: 'workspace_id,fb_user_id' })
    .select('id')
    .maybeSingle<{ id: string }>()
  if (upErr || !saved) dbFail('falha ao salvar perfil', upErr)

  // 5. Vira padrão só se o workspace não tiver perfil padrão conectado e válido.
  const padrao = lista.find((c) => c.is_patriarch)
  let isDefault = !!atual?.is_patriarch
  if (!isDefault && !(padrao && padrao.status === 'connected' && !isExpired(padrao.expires_at))) {
    // Índice único parcial: o padrão antigo (desconectado ou vencido) sai antes.
    if (padrao) {
      const { error: zErr } = await admin
        .from('fb_connections')
        .update({ is_patriarch: false })
        .eq('workspace_id', workspaceId)
        .eq('id', padrao.id)
      if (zErr) console.warn('[meta-connections] não foi possível tirar o perfil padrão antigo:', zErr.message)
    }
    const { error: padErr } = await admin
      .from('fb_connections')
      .update({ is_patriarch: true })
      .eq('workspace_id', workspaceId)
      .eq('id', saved.id)
    // 23505 = outra conexão simultânea já definiu o padrão: este só não vira padrão.
    if (!padErr) isDefault = true
    else if (padErr.code !== '23505') console.warn('[meta-connections] não foi possível definir o perfil padrão:', padErr.message)
  }

  // 6. Descoberta das contas: falha aqui não derruba a conexão (igual ao fb-oauth-callback).
  let accounts: SyncAccountsResult | null = null
  try {
    accounts = await syncConnectionAccounts(admin, workspaceId, saved.id, token)
  } catch (err) {
    console.error('[meta-connections] descoberta de contas falhou:', err instanceof Error ? err.message : String(err))
    avisos.push('Conexão salva, mas não deu para ler as contas de anúncio agora. Use "Atualizar contas".')
  }

  return {
    ok: true,
    connection_id: saved.id,
    profile_name: nome,
    is_default: isDefault,
    accounts,
    ...(avisos.length > 0 ? { warning: avisos.join(' ') } : {}),
  }
}

// ─────────────────────────── handler ───────────────────────────

Deno.serve(instrument('meta-connections', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST.')
    const body = await parseBody(req, bodySchema)
    const admin = createAdminClient()

    // Autorização própria: owner/admin ou service role.
    if (body.action === 'connect_token') {
      const auth = await authorizeConnectToken(req, admin, body.workspace_id)
      return jsonResponse(await connectToken(admin, auth.workspaceId, auth.userId, body.token))
    }

    const ctx = await requireAgency(req, admin, {
      write: body.action !== 'list',
      workspaceId: body.workspace_id ?? null,
    })

    switch (body.action) {
      case 'list':
        return jsonResponse(await list(admin, ctx.workspaceId))
      case 'refresh':
        return jsonResponse(await refresh(admin, ctx.workspaceId, body.connection_id))
      case 'disconnect':
        assertOwnerOrAdmin(ctx.role)
        return jsonResponse(await disconnect(admin, ctx.workspaceId, body.connection_id))
      case 'set_default':
        assertOwnerOrAdmin(ctx.role)
        return jsonResponse(await setDefault(admin, ctx.workspaceId, body.connection_id))
    }
  } catch (err) {
    return errorResponse(err, 'meta-connections')
  }
}))
