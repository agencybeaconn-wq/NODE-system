// Núcleo da integração Meta (multi-BM) para as edge functions.
//
// Regras que este módulo garante:
// - Token da Meta só é resolvido aqui, no servidor, por conta de anúncio:
//   ad_accounts(workspace, account).connection_id -> fb_connections.access_token.
//   Nunca vem do body/query e nunca volta para o navegador.
// - Sem fallback silencioso para outro perfil: conta sem perfil conectado é erro.
// - Token nunca é logado nem entra em mensagem de erro (inclusive nas URLs de
//   paginação da Graph, que trazem access_token e são limpas antes do uso).

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { z } from 'https://esm.sh/zod@3.25.76'
import { corsHeaders } from './cors.ts'

export const META_API_VERSION = 'v24.0'
const GRAPH_BASE = `https://graph.facebook.com/${META_API_VERSION}`

// ─────────────────────────── erros e respostas ───────────────────────────

/** Erro com status HTTP. A mensagem vai para o cliente: nunca colocar segredo nela. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

/** Erro devolvido pela Graph API (já sem token). */
export class MetaGraphError extends HttpError {
  constructor(
    status: number,
    message: string,
    public readonly metaCode: number | null,
    public readonly metaSubcode: number | null,
    public readonly fbtraceId: string | null,
  ) {
    super(status, message, { meta_code: metaCode, meta_subcode: metaSubcode, fbtrace_id: fbtraceId })
    this.name = 'MetaGraphError'
  }

  /** Token expirado, revogado ou sem sessão (código 190 / 102). */
  get isTokenError(): boolean {
    return this.metaCode === 190 || this.metaCode === 102
  }
}

/** Resposta JSON com os headers de CORS do projeto. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

/** Responde o preflight. Uso: `const pre = handleCors(req); if (pre) return pre`. */
export function handleCors(req: Request): Response | null {
  return req.method === 'OPTIONS' ? new Response('ok', { headers: corsHeaders }) : null
}

/** Converte qualquer erro em resposta JSON. Erro desconhecido vira 500 genérico. */
export function errorResponse(err: unknown, fnName = 'meta'): Response {
  if (err instanceof HttpError) {
    return jsonResponse({ error: err.message, ...(err.details ? { details: err.details } : {}) }, err.status)
  }
  if (err instanceof z.ZodError) {
    return jsonResponse({ error: 'Dados inválidos na requisição.', details: err.flatten() }, 400)
  }
  console.error(`[${fnName}] erro inesperado:`, err instanceof Error ? err.message : String(err))
  return jsonResponse({ error: 'Erro interno. Tente de novo em instantes.' }, 500)
}

// ─────────────────────────── validação (Zod) ───────────────────────────

const ACT_RE = /^(?:act_)?(\d{1,32})$/

/** 'act_123' ou '123' -> 'act_123'. Lança HttpError 400 se não for id de conta. */
export function normalizeActId(x: unknown): string {
  const s = typeof x === 'string' ? x.trim() : typeof x === 'number' && Number.isSafeInteger(x) ? String(x) : ''
  const m = ACT_RE.exec(s)
  if (!m) throw new HttpError(400, 'ID de conta de anúncio inválido. Use act_<número> ou só o número.')
  return `act_${m[1]}`
}

const actIdSchema = z
  .union([z.string(), z.number()])
  .refine((v) => ACT_RE.test(String(v).trim()), { message: 'ID de conta de anúncio inválido (use act_<número>).' })
  .transform((v) => normalizeActId(String(v)))

export const metaZ = {
  /** Aceita 'act_n' ou 'n' e devolve sempre 'act_n'. */
  actId: actIdSchema,
  /** Lista de contas (máx. 50), normalizada e sem repetição. */
  actIdList: z
    .array(actIdSchema)
    .max(50, 'No máximo 50 contas por loja.')
    .transform((list) => [...new Set(list)]),
  uuid: z.string().uuid('Identificador inválido.'),
  /** ID numérico de objeto da Graph (campanha, conjunto, anúncio, página...). Impede montar caminho arbitrário. */
  objectId: z
    .union([z.string(), z.number()])
    .transform(String)
    .pipe(z.string().regex(/^\d{1,32}$/, 'ID da Meta inválido.')),
}

/** Lê o body JSON e valida. 400 com detalhes se não bater com o schema. */
export async function parseBody<S extends z.ZodTypeAny>(req: Request, schema: S): Promise<z.output<S>> {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    throw new HttpError(400, 'Corpo da requisição precisa ser JSON válido.')
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new HttpError(400, 'Dados inválidos na requisição.', parsed.error.flatten())
  return parsed.data
}

// ─────────────────────────── clientes e autenticação ───────────────────────────

function requireEnv(name: string): string {
  const v = Deno.env.get(name)
  if (!v) throw new HttpError(500, `Configuração ausente no servidor: ${name}.`)
  return v
}

/** Cliente com service_role (ignora RLS). Só usar depois de autorizar o chamador. */
export function createAdminClient(): SupabaseClient {
  return createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

function bearer(req: Request): string | null {
  const h = req.headers.get('Authorization') ?? req.headers.get('authorization')
  if (!h) return null
  const m = /^Bearer\s+(.+)$/i.exec(h.trim())
  return m ? m[1].trim() : null
}

/** Compara segredos em tempo constante (não vaza o tamanho do prefixo certo). */
export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a)
  const eb = new TextEncoder().encode(b)
  let diff = ea.length ^ eb.length
  const n = Math.max(ea.length, eb.length)
  for (let i = 0; i < n; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0)
  return diff === 0
}

/**
 * Service role no Authorization (outra edge ou backend). É o único caminho
 * interno aceito para gravar credencial: o segredo do X-Internal-Auth já esteve
 * legível pela API e não autoriza escrita de token.
 */
export function isServiceRoleRequest(req: Request): boolean {
  const token = bearer(req)
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  return !!token && !!key && timingSafeEqual(token, key)
}

/**
 * Chamada interna: service role no Authorization (outra edge) ou o segredo
 * interno do projeto no header X-Internal-Auth (cron/trigger via pg_net, que lê
 * o mesmo segredo do Vault com public._get_internal_secret()).
 */
export function isInternalRequest(req: Request): boolean {
  if (isServiceRoleRequest(req)) return true
  const internal = req.headers.get('x-internal-auth')
  const secret = Deno.env.get('LEVER_MCP_INTERNAL_SECRET')
  return !!internal && !!secret && timingSafeEqual(internal, secret)
}

/** Valida o JWT do Authorization. 401 sem sessão ou com sessão inválida. */
export async function requireUser(req: Request, admin: SupabaseClient): Promise<{ id: string; email: string | null }> {
  const jwt = bearer(req)
  if (!jwt) throw new HttpError(401, 'Login obrigatório.')
  const { data, error } = await admin.auth.getUser(jwt)
  const user = data?.user
  if (error || !user) throw new HttpError(401, 'Sessão inválida ou expirada. Entre de novo.')
  return { id: user.id, email: user.email ?? null }
}

export type AgencyRole = 'owner' | 'admin' | 'operator' | 'restricted' | string

export interface AgencyContext {
  userId: string
  email: string | null
  workspaceId: string
  role: AgencyRole
}

export interface RequireAgencyOptions {
  /** Ação de escrita: bloqueia role 'restricted'. */
  write?: boolean
  /** Workspace pedido pelo front. Obrigatório só se a pessoa estiver em mais de um. */
  workspaceId?: string | null
}

/**
 * Valida o JWT e exige que a pessoa seja da agência (dono do workspace ou
 * team_member ativo com user_type null/'agency'). 401 sem sessão, 403 se não é agência.
 */
export async function requireAgency(
  req: Request,
  admin: SupabaseClient,
  opts: RequireAgencyOptions = {},
): Promise<AgencyContext> {
  const user = await requireUser(req, admin)
  const roles = await agencyRoles(admin, user.id)

  let workspaceId: string
  if (opts.workspaceId) {
    if (!metaZ.uuid.safeParse(opts.workspaceId).success) throw new HttpError(400, 'workspace_id inválido.')
    if (!roles.has(opts.workspaceId)) throw new HttpError(403, 'Você não faz parte da equipe deste workspace.')
    workspaceId = opts.workspaceId
  } else if (roles.size === 1) {
    workspaceId = [...roles.keys()][0]
  } else if (roles.size === 0) {
    throw new HttpError(403, 'Acesso restrito à equipe da agência.')
  } else {
    throw new HttpError(400, 'Você está em mais de um workspace: informe workspace_id.')
  }

  const role = roles.get(workspaceId)!
  if (opts.write && role === 'restricted') {
    throw new HttpError(403, 'Seu perfil é restrito e não pode alterar integrações.')
  }
  return { userId: user.id, email: user.email, workspaceId, role }
}

// Cargos que o front trata como cliente do portal (DashboardContext, TeamConnections).
const CLIENT_ROLES = new Set(['client', 'cliente'])

/**
 * Workspaces em que o usuário é da agência, com o cargo: dono do workspace ou
 * team_member ativo com user_type null/'agency', SEM vínculo com loja e com cargo
 * que não seja de cliente. Mesma regra de public.is_active_agency_member no banco.
 * Regra única para requireAgency e assertAgencyMember.
 */
async function agencyRoles(admin: SupabaseClient, userId: string): Promise<Map<string, AgencyRole>> {
  const [owned, members] = await Promise.all([
    admin.from('workspaces').select('id').eq('owner_id', userId),
    admin
      .from('team_members')
      .select('workspace_id, role, user_type, linked_client_id')
      .eq('user_id', userId)
      .eq('status', 'active'),
  ])
  if (owned.error || members.error) {
    console.error('[meta] falha ao ler vínculo da agência:', owned.error?.message ?? members.error?.message)
    throw new HttpError(500, 'Não foi possível verificar seu acesso. Tente de novo.')
  }

  // Dono vale mais que qualquer cargo de team_members no mesmo workspace.
  const roles = new Map<string, AgencyRole>()
  for (const m of (members.data ?? []) as {
    workspace_id: string | null; role: string | null; user_type: string | null; linked_client_id: string | null
  }[]) {
    if (!m.workspace_id) continue
    if (m.user_type !== null && m.user_type !== 'agency') continue
    // Linha de cliente do portal (vínculo com loja ou cargo de cliente) nunca é agência.
    if (m.linked_client_id) continue
    if (m.role && CLIENT_ROLES.has(m.role.trim().toLowerCase())) continue
    roles.set(m.workspace_id, m.role ?? 'operator')
  }
  for (const w of (owned.data ?? []) as { id: string }[]) roles.set(w.id, 'owner')
  return roles
}

/**
 * Mesma regra de requireAgency, sem JWT: para quando o usuário vem de um state
 * assinado (retorno do OAuth). 403 se não é da agência no workspace ou, em
 * escrita, se o cargo é 'restricted'.
 */
export async function assertAgencyMember(
  admin: SupabaseClient,
  userId: string,
  workspaceId: string,
  opts: { write?: boolean } = {},
): Promise<AgencyRole> {
  const role = (await agencyRoles(admin, userId)).get(workspaceId)
  if (!role) throw new HttpError(403, 'Você não faz parte da equipe deste workspace.')
  if (opts.write && role === 'restricted') {
    throw new HttpError(403, 'Seu perfil é restrito e não pode alterar integrações.')
  }
  return role
}

// ─────────────────────────── resolução de token ───────────────────────────

export interface ResolvedToken {
  token: string
  connectionId: string
}

interface ConnRow {
  id: string
  access_token: string | null
  status: string | null
  expires_at: string | null
  profile_name: string | null
  name: string | null
}

function isExpired(expiresAt: string | null): boolean {
  return !!expiresAt && new Date(expiresAt).getTime() <= Date.now()
}

/**
 * Token do perfil dono da conta no workspace. Sem fallback: se a conta não
 * tem perfil conectado e válido, lança 409 explicando o que fazer.
 */
export async function getAccountToken(
  admin: SupabaseClient,
  workspaceId: string,
  actId: string,
): Promise<ResolvedToken> {
  const account = normalizeActId(actId)

  const { data: acc, error: accErr } = await admin
    .from('ad_accounts')
    .select('connection_id')
    .eq('workspace_id', workspaceId)
    .eq('account_id', account)
    .maybeSingle()
  if (accErr) {
    console.error('[meta] falha ao ler ad_accounts:', accErr.message)
    throw new HttpError(500, 'Não foi possível ler a conta de anúncio.')
  }
  if (!acc) {
    throw new HttpError(404, `A conta ${account} não está registrada neste workspace. Conecte um perfil do Facebook que enxergue essa conta.`)
  }
  if (!acc.connection_id) {
    throw new HttpError(409, `A conta ${account} está sem perfil do Facebook conectado. Reconecte ou atualize um perfil que tenha acesso a ela.`)
  }

  const { data: conn, error: connErr } = await admin
    .from('fb_connections')
    .select('id, access_token, status, expires_at, profile_name, name')
    .eq('id', acc.connection_id)
    .eq('workspace_id', workspaceId)
    .maybeSingle<ConnRow>()
  if (connErr) {
    console.error('[meta] falha ao ler fb_connections:', connErr.message)
    throw new HttpError(500, 'Não foi possível ler o perfil do Facebook da conta.')
  }

  const perfil = conn?.profile_name || conn?.name || 'do Facebook'
  if (!conn || conn.status !== 'connected' || !conn.access_token) {
    throw new HttpError(409, `O perfil ${perfil} da conta ${account} está desconectado. Reconecte o perfil em Conexões.`)
  }
  if (isExpired(conn.expires_at)) {
    throw new HttpError(409, `O acesso do perfil ${perfil} expirou. Reconecte o perfil em Conexões.`)
  }
  return { token: conn.access_token, connectionId: conn.id }
}

/**
 * Token para chamadas que não dependem de conta (busca de interesses, geo...):
 * perfil padrão (is_patriarch) e, se não houver, o conectado mais recente.
 */
export async function getWorkspaceToken(admin: SupabaseClient, workspaceId: string): Promise<ResolvedToken> {
  const { data, error } = await admin
    .from('fb_connections')
    .select('id, access_token, status, expires_at, profile_name, name')
    .eq('workspace_id', workspaceId)
    .eq('status', 'connected')
    .not('access_token', 'is', null)
    .order('is_patriarch', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(20)
  if (error) {
    console.error('[meta] falha ao ler fb_connections:', error.message)
    throw new HttpError(500, 'Não foi possível ler os perfis do Facebook.')
  }
  const conn = ((data ?? []) as ConnRow[]).find((c) => c.access_token && !isExpired(c.expires_at))
  if (!conn) throw new HttpError(409, 'Nenhum perfil do Facebook conectado neste workspace. Conecte um em Conexões.')
  return { token: conn.access_token!, connectionId: conn.id }
}

// ─────────────────────────── loja -> contas ───────────────────────────

export interface StoreAccounts {
  clientId: string
  workspaceId: string
  name: string | null
  accounts: string[]
}

/**
 * Contas vinculadas à loja (agency_clients.selected_ad_accounts), normalizadas
 * e sem repetição. Com `workspaceId`, loja de outro workspace vira 404.
 */
export async function getStoreAccounts(
  admin: SupabaseClient,
  clientId: string,
  workspaceId?: string,
): Promise<StoreAccounts> {
  if (!metaZ.uuid.safeParse(clientId).success) throw new HttpError(400, 'client_id inválido.')

  const { data, error } = await admin
    .from('agency_clients')
    .select('id, name, workspace_id, selected_ad_accounts')
    .eq('id', clientId)
    .maybeSingle<{ id: string; name: string | null; workspace_id: string | null; selected_ad_accounts: string[] | null }>()
  if (error) {
    console.error('[meta] falha ao ler agency_clients:', error.message)
    throw new HttpError(500, 'Não foi possível ler a loja.')
  }
  if (!data || !data.workspace_id || (workspaceId && data.workspace_id !== workspaceId)) {
    throw new HttpError(404, 'Loja não encontrada.')
  }

  const accounts: string[] = []
  let invalidas = 0
  for (const raw of data.selected_ad_accounts ?? []) {
    try {
      const act = normalizeActId(raw)
      if (!accounts.includes(act)) accounts.push(act)
    } catch {
      invalidas++
    }
  }
  if (invalidas > 0) console.warn(`[meta] loja ${clientId}: ${invalidas} conta(s) inválida(s) ignorada(s) em selected_ad_accounts`)

  return { clientId: data.id, workspaceId: data.workspace_id, name: data.name, accounts }
}

// ─────────────────────────── Graph API ───────────────────────────

export type GraphParams = Record<string, string | number | boolean | null | undefined>

export interface GraphOptions {
  method?: 'GET' | 'POST' | 'DELETE'
  /** Corpo de POST (vira JSON). */
  body?: Record<string, unknown>
  /** Padrão 30 s. */
  timeoutMs?: number
}

export interface GraphPagedOptions {
  /** Padrão 10, teto 50. */
  maxPages?: number
  timeoutMs?: number
}

export interface GraphPage<T> {
  data: T[]
  /** true se parou no limite de páginas com mais resultado disponível. */
  truncated: boolean
}

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80000, 80003, 80004, 80014])

function graphUrl(path: string, params?: GraphParams): URL {
  const url = path.startsWith('https://graph.facebook.com/')
    ? new URL(path)
    : new URL(`${GRAPH_BASE}/${path.replace(/^\/+/, '')}`)
  if (url.hostname !== 'graph.facebook.com') throw new HttpError(500, 'URL da Graph API inválida.')
  // Token vai só no header; nunca na URL (que pode aparecer em log).
  url.searchParams.delete('access_token')
  for (const [k, v] of Object.entries(params ?? {})) {
    if (k === 'access_token') continue
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
  }
  return url
}

async function toMetaError(res: Response): Promise<MetaGraphError> {
  let e: { message?: string; code?: number; error_subcode?: number; fbtrace_id?: string; error_user_msg?: string } = {}
  try {
    e = ((await res.json()) as { error?: typeof e })?.error ?? {}
  } catch { /* corpo não-JSON: segue com o status */ }
  const code = typeof e.code === 'number' ? e.code : null
  const sub = typeof e.error_subcode === 'number' ? e.error_subcode : null
  const detalhe = e.error_user_msg || e.message || `HTTP ${res.status}`

  if (code === 190 || code === 102) {
    return new MetaGraphError(409, 'O acesso do perfil do Facebook expirou ou foi revogado. Reconecte o perfil em Conexões.', code, sub, e.fbtrace_id ?? null)
  }
  if (code !== null && RATE_LIMIT_CODES.has(code)) {
    return new MetaGraphError(429, 'A Meta limitou as chamadas desta conta agora. Tente de novo em alguns minutos.', code, sub, e.fbtrace_id ?? null)
  }
  if (code === 10 || code === 200 || (code !== null && code >= 200 && code < 300)) {
    return new MetaGraphError(403, `O perfil não tem permissão para isso na Meta: ${detalhe}`, code, sub, e.fbtrace_id ?? null)
  }
  return new MetaGraphError(502, `Erro da Meta${code !== null ? ` (código ${code})` : ''}: ${detalhe}`, code, sub, e.fbtrace_id ?? null)
}

/** Uma chamada à Graph API. Token no header Authorization; nunca logado. */
export async function graph<T = unknown>(
  token: string,
  path: string,
  params?: GraphParams,
  opts: GraphOptions = {},
): Promise<T> {
  const method = opts.method ?? 'GET'
  const url = graphUrl(path, params)
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
  let body: string | undefined
  if (opts.body !== undefined) {
    if (method === 'GET') throw new HttpError(500, 'Chamada GET à Graph não aceita corpo.')
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }

  let res: Response
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) })
  } catch (err) {
    const timeout = err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new HttpError(504, timeout ? 'A Meta demorou demais para responder.' : 'Falha de rede ao falar com a Meta.')
  }
  if (!res.ok) throw await toMetaError(res)
  return (await res.json()) as T
}

/** GET paginado (segue paging.next) até `maxPages`. */
export async function graphPaged<T = unknown>(
  token: string,
  path: string,
  params?: GraphParams,
  opts: GraphPagedOptions = {},
): Promise<GraphPage<T>> {
  const maxPages = Math.min(Math.max(opts.maxPages ?? 10, 1), 50)
  const data: T[] = []
  let next: string | null = null
  let page = 0
  do {
    const res: { data?: T[]; paging?: { next?: string } } = next
      ? await graph(token, next, undefined, { timeoutMs: opts.timeoutMs })
      : await graph(token, path, params, { timeoutMs: opts.timeoutMs })
    data.push(...(res.data ?? []))
    next = res.paging?.next ?? null
    page++
  } while (next && page < maxPages)
  return { data, truncated: !!next }
}

/**
 * Fetch cru à Graph (devolve o Response sem tratar erro), para código antigo que lê
 * `.error` do JSON ou manda multipart. O token vai só no header, nunca na URL.
 */
export function graphFetch(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  return fetch(url, { ...init, headers })
}

/**
 * Token da página do Facebook que o perfil administra: a página preferida (se vier)
 * ou a primeira. Uso só no servidor; nunca devolver ao navegador.
 */
export async function getPageToken(
  userToken: string,
  preferredPageId?: string | null,
): Promise<{ pageId: string; token: string }> {
  const pages = await graph<{ data?: { id: string; access_token?: string }[] }>(userToken, 'me/accounts', {
    fields: 'id,access_token',
    limit: 100,
  })
  const page = preferredPageId ? pages.data?.find((p) => p.id === preferredPageId) : pages.data?.[0]
  if (!page?.access_token) {
    throw new HttpError(409, 'Nenhuma página do Facebook disponível. Confira se o perfil é admin da página e reconecte em Conexões.')
  }
  return { pageId: page.id, token: page.access_token }
}

// ─────────────────────────── descoberta de contas ───────────────────────────

interface MetaAdAccount {
  id: string
  name?: string
  currency?: string
  account_status?: number
  business?: { id?: string; name?: string }
}

export interface SyncAccountsResult {
  /** Contas que o perfil enxerga. */
  found: number
  /** Contas que passaram a usar este perfil. */
  linked: number
  /** Contas que já são de outro perfil conectado (só nome/BM/status atualizados). */
  keptOther: number
  truncated: boolean
}

/**
 * Lê /me/adaccounts do perfil e faz upsert em ad_accounts (workspace, account_id).
 * A conta passa a usar este perfil só se não tiver perfil ou se o atual não
 * estiver conectado e válido (desconectado, a reautorizar ou vencido): não rouba
 * conta de outro perfil ativo.
 * Usada pelo fb-oauth-callback e pelo refresh de meta-connections.
 */
export async function syncConnectionAccounts(
  admin: SupabaseClient,
  workspaceId: string,
  connectionId: string,
  token: string,
): Promise<SyncAccountsResult> {
  const { data: metaAccounts, truncated } = await graphPaged<MetaAdAccount>(
    token,
    'me/adaccounts',
    { fields: 'id,name,currency,account_status,business{id,name}', limit: 200 },
    { maxPages: 25 },
  )

  const seen = new Map<string, MetaAdAccount>()
  for (const a of metaAccounts) {
    try {
      seen.set(normalizeActId(a.id), a)
    } catch { /* id fora do padrão: ignora */ }
  }
  if (seen.size === 0) return { found: 0, linked: 0, keptOther: 0, truncated }

  const ids = [...seen.keys()]
  const [existing, conns] = await Promise.all([
    admin.from('ad_accounts').select('account_id, connection_id').eq('workspace_id', workspaceId).in('account_id', ids),
    admin.from('fb_connections').select('id, status, access_token, expires_at').eq('workspace_id', workspaceId),
  ])
  if (existing.error || conns.error) {
    console.error('[meta] falha ao ler contas/perfis existentes:', existing.error?.message ?? conns.error?.message)
    throw new HttpError(500, 'Não foi possível atualizar as contas de anúncio.')
  }

  // Perfil vencido conta como inativo (mesma regra de getAccountToken): senão a
  // conta fica presa nele mesmo com este perfil válido enxergando a conta.
  const ativos = new Set(
    ((conns.data ?? []) as { id: string; status: string | null; access_token: string | null; expires_at: string | null }[])
      .filter((c) => c.status === 'connected' && !!c.access_token && !isExpired(c.expires_at))
      .map((c) => c.id),
  )
  const donoAtual = new Map(
    ((existing.data ?? []) as { account_id: string; connection_id: string | null }[]).map((r) => [r.account_id, r.connection_id]),
  )

  const now = new Date().toISOString()
  let linked = 0
  let keptOther = 0
  const rows = ids.map((account_id) => {
    const a = seen.get(account_id)!
    const atual = donoAtual.get(account_id) ?? null
    const manterOutro = !!atual && atual !== connectionId && ativos.has(atual)
    if (manterOutro) keptOther++
    else if (atual !== connectionId) linked++
    return {
      workspace_id: workspaceId,
      account_id,
      connection_id: manterOutro ? atual : connectionId,
      name: a.name ?? null,
      currency: a.currency ?? null,
      account_status: typeof a.account_status === 'number' ? a.account_status : null,
      business_id: a.business?.id ?? null,
      business_name: a.business?.name ?? null,
      last_seen_at: now,
    }
  })

  const { error: upErr } = await admin.from('ad_accounts').upsert(rows, { onConflict: 'workspace_id,account_id' })
  if (upErr) {
    console.error('[meta] falha no upsert de ad_accounts:', upErr.message)
    throw new HttpError(500, 'Não foi possível salvar as contas de anúncio.')
  }
  return { found: ids.length, linked, keptOther, truncated }
}

// ─────────────────────────── state do OAuth (assinado e de uso único) ───────────────────────────
//
// O state leva workspace + usuário + validade + nonce, assinado com HMAC. O nonce
// também fica gravado em public.meta_oauth_states (só service_role) e o callback
// o consome com DELETE ... RETURNING: o mesmo link do dialog não liga um segundo
// perfil, nem se alguém copiar a URL do histórico, de um print ou de um chat.

const OAUTH_STATE_TTL_MS = 5 * 60 * 1000

/**
 * Login pelo Facebook (OAuth) só funciona com META_OAUTH_ENABLED exatamente 'true'.
 * O padrão é desligado: a conexão oficial é por token do app (meta-connections,
 * ação connect_token). Conferido no meta-oauth-start e no fb-oauth-callback.
 */
export function isMetaOAuthEnabled(): boolean {
  return Deno.env.get('META_OAUTH_ENABLED') === 'true'
}

const oauthStateSchema = z.object({
  ws: z.string().uuid(),
  uid: z.string().uuid(),
  exp: z.number().int().positive(),
  nonce: z.string().min(16).max(64),
})

export type OAuthState = z.infer<typeof oauthStateSchema>

function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)
  const bin = atob(pad)
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

// Chave do state = HMAC(service_role_key, "meta-oauth-state"): não reusa a chave crua.
async function stateKey(): Promise<CryptoKey> {
  const enc = new TextEncoder()
  const master = await crypto.subtle.importKey(
    'raw', enc.encode(requireEnv('SUPABASE_SERVICE_ROLE_KEY')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const derived = new Uint8Array(await crypto.subtle.sign('HMAC', master, enc.encode('meta-oauth-state')))
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

/**
 * Gera o `state` do dialog do Facebook (payload base64url + '.' + HMAC) e grava o
 * nonce para uso único. Vale 5 min.
 */
export async function signOAuthState(admin: SupabaseClient, workspaceId: string, userId: string): Promise<string> {
  const payload: OAuthState = {
    ws: workspaceId,
    uid: userId,
    exp: Date.now() + OAUTH_STATE_TTL_MS,
    nonce: b64url(crypto.getRandomValues(new Uint8Array(18))),
  }
  oauthStateSchema.parse(payload)

  // Limpa nonces vencidos (nunca consumidos) antes de gravar o novo.
  const { error: limpaErr } = await admin.from('meta_oauth_states').delete().lt('expires_at', new Date().toISOString())
  if (limpaErr) console.warn('[meta] falha ao limpar states vencidos:', limpaErr.message)

  const { error } = await admin.from('meta_oauth_states').insert({
    nonce: payload.nonce,
    workspace_id: workspaceId,
    user_id: userId,
    expires_at: new Date(payload.exp).toISOString(),
  })
  if (error) {
    console.error('[meta] falha ao gravar state do OAuth:', error.message)
    throw new HttpError(500, 'Não foi possível iniciar a conexão com o Facebook. Tente de novo.')
  }

  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)))
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await stateKey(), new TextEncoder().encode(body)))
  return `${body}.${b64url(sig)}`
}

/**
 * Valida assinatura e validade do `state` e CONSOME o nonce (uso único).
 * Lança HttpError 400 se não bater, se venceu ou se já foi usado.
 */
export async function verifyOAuthState(admin: SupabaseClient, state: string | null): Promise<OAuthState> {
  const invalido = new HttpError(400, 'Link de conexão inválido, expirado ou já usado. Comece a conexão de novo pelo sistema.')
  if (!state || state.length > 1024) throw invalido
  const parts = state.split('.')
  if (parts.length !== 2) throw invalido
  const [body, sig] = parts

  let ok = false
  try {
    ok = await crypto.subtle.verify('HMAC', await stateKey(), fromB64url(sig), new TextEncoder().encode(body))
  } catch {
    ok = false
  }
  if (!ok) throw invalido

  let parsed: OAuthState
  try {
    parsed = oauthStateSchema.parse(JSON.parse(new TextDecoder().decode(fromB64url(body))))
  } catch {
    throw invalido
  }
  if (parsed.exp <= Date.now()) throw invalido

  // Uso único: só um retorno consegue apagar a linha do nonce.
  const { data, error } = await admin
    .from('meta_oauth_states')
    .delete()
    .eq('nonce', parsed.nonce)
    .gt('expires_at', new Date().toISOString())
    .select('workspace_id, user_id')
  if (error) {
    console.error('[meta] falha ao consumir state do OAuth:', error.message)
    throw new HttpError(500, 'Não foi possível validar a conexão. Tente de novo.')
  }
  const row = (data ?? [])[0] as { workspace_id: string; user_id: string } | undefined
  if (!row || row.workspace_id !== parsed.ws || row.user_id !== parsed.uid) throw invalido
  return parsed
}
