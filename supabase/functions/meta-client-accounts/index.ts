// Vínculo loja -> contas de anúncio da Meta (multi-BM).
//
// - list: contas registradas no workspace (ad_accounts), agrupáveis por BM, com o
//   perfil do Facebook que atende cada uma e se ela está marcada na loja. Sem token.
// - save: grava agency_clients.selected_ad_accounts. Só agência, nunca role
//   'restricted', só loja do mesmo workspace e só contas registradas nesse workspace.
//
// A mesma conta pode estar em mais de uma loja (permitido de propósito).
import { z } from 'https://esm.sh/zod@3.25.76'
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { instrument } from '../_shared/logger.ts'
import {
  createAdminClient,
  errorResponse,
  getStoreAccounts,
  handleCors,
  HttpError,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const FN = 'meta-client-accounts'
// Teto de segurança da leitura de contas do workspace (paginada de 1000 em 1000).
const MAX_ACCOUNTS = 5000
const PAGE = 1000

const bodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('list'),
    client_id: metaZ.uuid,
    workspace_id: metaZ.uuid.nullish(),
  }),
  z.object({
    action: z.literal('save'),
    client_id: metaZ.uuid,
    account_ids: metaZ.actIdList,
    workspace_id: metaZ.uuid.nullish(),
  }),
])

interface AccountRow {
  account_id: string
  name: string | null
  currency: string | null
  account_status: number | null
  business_id: string | null
  business_name: string | null
  connection_id: string | null
  last_seen_at: string | null
}

interface ConnectionRow {
  id: string
  profile_name: string | null
  name: string | null
  status: string | null
  expires_at: string | null
}

type ConnectionState = 'connected' | 'disconnected' | 'expired'

function connectionState(c: ConnectionRow): ConnectionState {
  // reauth_required = a Meta recusou o token no sync: reconectar resolve, como no vencido.
  if (c.status === 'reauth_required') return 'expired'
  if (c.status !== 'connected') return 'disconnected'
  if (c.expires_at && new Date(c.expires_at).getTime() <= Date.now()) return 'expired'
  return 'connected'
}

async function loadWorkspaceAccounts(admin: SupabaseClient, workspaceId: string): Promise<AccountRow[]> {
  const rows: AccountRow[] = []
  for (let from = 0; from < MAX_ACCOUNTS; from += PAGE) {
    const { data, error } = await admin
      .from('ad_accounts')
      .select('account_id, name, currency, account_status, business_id, business_name, connection_id, last_seen_at')
      .eq('workspace_id', workspaceId)
      .order('account_id', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) {
      console.error(`[${FN}] falha ao ler ad_accounts:`, error.message)
      throw new HttpError(500, 'Não foi possível ler as contas de anúncio.')
    }
    rows.push(...((data ?? []) as AccountRow[]))
    if (!data || data.length < PAGE) break
  }
  return rows
}

// Só colunas sem token: o access_token nunca é lido aqui.
async function loadConnections(admin: SupabaseClient, workspaceId: string): Promise<Map<string, ConnectionRow>> {
  const { data, error } = await admin
    .from('fb_connections')
    .select('id, profile_name, name, status, expires_at')
    .eq('workspace_id', workspaceId)
  if (error) {
    console.error(`[${FN}] falha ao ler fb_connections:`, error.message)
    throw new HttpError(500, 'Não foi possível ler os perfis do Facebook.')
  }
  return new Map(((data ?? []) as ConnectionRow[]).map((c) => [c.id, c]))
}

/** Conta só pode ser usada se o perfil dela existe e está conectado. */
function isUsable(acc: AccountRow, conns: Map<string, ConnectionRow>): boolean {
  const conn = acc.connection_id ? conns.get(acc.connection_id) : undefined
  return !!conn && connectionState(conn) === 'connected'
}

async function handleList(admin: SupabaseClient, workspaceId: string, clientId: string): Promise<Response> {
  const store = await getStoreAccounts(admin, clientId, workspaceId)
  const [accounts, conns] = await Promise.all([
    loadWorkspaceAccounts(admin, workspaceId),
    loadConnections(admin, workspaceId),
  ])

  const selected = new Set(store.accounts)
  const registered = new Set(accounts.map((a) => a.account_id))

  return jsonResponse({
    client_id: store.clientId,
    selected_account_ids: store.accounts,
    // Contas marcadas na loja que não existem mais em ad_accounts do workspace.
    missing_account_ids: store.accounts.filter((id) => !registered.has(id)),
    profiles_count: conns.size,
    accounts: accounts.map((a) => {
      const conn = a.connection_id ? conns.get(a.connection_id) : undefined
      return {
        account_id: a.account_id,
        name: a.name,
        currency: a.currency,
        account_status: a.account_status,
        business_id: a.business_id,
        business_name: a.business_name,
        last_seen_at: a.last_seen_at,
        selected: selected.has(a.account_id),
        usable: isUsable(a, conns),
        profile: conn
          ? { id: conn.id, name: conn.profile_name || conn.name, state: connectionState(conn) }
          : null,
      }
    }),
  })
}

async function handleSave(
  admin: SupabaseClient,
  workspaceId: string,
  clientId: string,
  accountIds: string[],
): Promise<Response> {
  const store = await getStoreAccounts(admin, clientId, workspaceId)
  const jaNaLoja = new Set(store.accounts)

  let rows: AccountRow[] = []
  let conns = new Map<string, ConnectionRow>()
  if (accountIds.length > 0) {
    const [accRes, connMap] = await Promise.all([
      admin
        .from('ad_accounts')
        .select('account_id, name, currency, account_status, business_id, business_name, connection_id, last_seen_at')
        .eq('workspace_id', workspaceId)
        .in('account_id', accountIds),
      loadConnections(admin, workspaceId),
    ])
    if (accRes.error) {
      console.error(`[${FN}] falha ao ler ad_accounts:`, accRes.error.message)
      throw new HttpError(500, 'Não foi possível conferir as contas de anúncio.')
    }
    rows = (accRes.data ?? []) as AccountRow[]
    conns = connMap
  }

  const porId = new Map(rows.map((r) => [r.account_id, r]))
  const naoRegistradas = accountIds.filter((id) => !porId.has(id))
  if (naoRegistradas.length > 0) {
    throw new HttpError(
      400,
      `Conta(s) não registrada(s) neste workspace: ${naoRegistradas.join(', ')}. Conecte ou atualize o perfil do Facebook que enxerga essas contas.`,
      { account_ids: naoRegistradas },
    )
  }

  // Conta nova na loja precisa de perfil conectado. Conta que já estava na loja e
  // perdeu o perfil pode continuar marcada (a sincronização pula com motivo), para
  // não apagar o vínculo enquanto o perfil é reconectado.
  const semPerfilNovas = accountIds.filter((id) => !jaNaLoja.has(id) && !isUsable(porId.get(id)!, conns))
  if (semPerfilNovas.length > 0) {
    throw new HttpError(
      409,
      `Conta(s) sem perfil do Facebook conectado: ${semPerfilNovas.join(', ')}. Reconecte o perfil em Conexões antes de vincular.`,
      { account_ids: semPerfilNovas },
    )
  }
  const semPerfilMantidas = accountIds.filter((id) => jaNaLoja.has(id) && !isUsable(porId.get(id)!, conns))

  const { data: updated, error: upErr } = await admin
    .from('agency_clients')
    .update({ selected_ad_accounts: accountIds })
    .eq('id', clientId)
    .eq('workspace_id', workspaceId)
    .select('id')
  if (upErr) {
    console.error(`[${FN}] falha ao gravar selected_ad_accounts:`, upErr.message)
    throw new HttpError(500, 'Não foi possível salvar as contas da loja.')
  }
  if (!updated || updated.length === 0) throw new HttpError(404, 'Loja não encontrada.')

  const nova = new Set(accountIds)
  return jsonResponse({
    client_id: clientId,
    selected_account_ids: accountIds,
    added: accountIds.filter((id) => !jaNaLoja.has(id)),
    removed: store.accounts.filter((id) => !nova.has(id)),
    kept_without_profile: semPerfilMantidas,
  })
}

Deno.serve(instrument(FN, async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Método não permitido. Use POST.')

    const body = await parseBody(req, bodySchema)
    const admin = createAdminClient()
    const ctx = await requireAgency(req, admin, {
      write: body.action === 'save',
      workspaceId: body.workspace_id ?? null,
    })

    if (body.action === 'list') return await handleList(admin, ctx.workspaceId, body.client_id)
    return await handleSave(admin, ctx.workspaceId, body.client_id, body.account_ids)
  } catch (err) {
    return errorResponse(err, FN)
  }
}))
