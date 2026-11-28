// Sincroniza campanhas e métricas diárias da Meta POR LOJA (agency_clients).
//
// - Quem chama: agência logada (JWT; só lojas do próprio workspace) ou chamada
//   interna (service role ou X-Internal-Auth; cron/outra edge; pode filtrar por
//   workspace_id).
// - Cada loja usa TODAS as contas de selected_ad_accounts, cada conta com o token
//   do perfil dono dela (getAccountToken). Conta sem perfil entra em `skipped`
//   com o motivo e não derruba a leitura das outras.
// - Grava campaigns (upsert por id), insights por campanha/dia (em BRL) e
//   client_daily_metrics por (client_id, date) SÓ no intervalo sincronizado,
//   com zero nos dias sem gasto. Nunca apaga o histórico.
// - Se QUALQUER conta da loja não foi lida (sem perfil, sem permissão, token
//   revogado, limite, rede), a loja não é regravada: a soma ficaria menor que a
//   real e apagaria os números certos já gravados. O motivo volta em `stores`.
//
// Body: { client_id?, account_id?, workspace_id?, days? (1-90), date_preset? }
// (aceita os nomes antigos accountId e datePreset; campos de token são ignorados).

import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  HttpError,
  MetaGraphError,
  createAdminClient,
  errorResponse,
  getAccountToken,
  graphPaged,
  handleCors,
  isInternalRequest,
  jsonResponse,
  metaZ,
  normalizeActId,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'
import {
  addDays,
  addTotals,
  dateList,
  emptyTotals,
  mapPool,
  rowTotals,
  todayInBrazil,
  type CampaignInsightRow,
  type MetricTotals,
} from '../_shared/meta-metrics.ts'

const FN = 'sync-meta-campaigns'
const presetZ = z.enum(['today', 'yesterday', 'last_7d', 'last_14d', 'last_30d', 'this_month', 'last_month'])

const bodySchema = z.object({
  client_id: metaZ.uuid.optional(),
  account_id: metaZ.actId.optional(),
  accountId: metaZ.actId.optional(),
  // null vale como ausente (front sem workspace resolvido ainda).
  workspace_id: metaZ.uuid.nullish(),
  days: z.number().int().min(1, 'days mínimo 1.').max(90, 'days máximo 90.').optional(),
  date_preset: presetZ.optional(),
  datePreset: presetZ.optional(),
})

type Preset = z.infer<typeof presetZ>

interface Range {
  since: string
  until: string
}

interface Store {
  id: string
  name: string | null
  workspaceId: string
  accounts: string[]
  cartpanda_status: string | null
  cartpanda_store_slug: string | null
  cartpanda_bearer_token: string | null
}

interface AccountResult {
  workspaceId: string
  account: string
  status: 'synced' | 'skipped' | 'error'
  reason: string | null
  currency: string | null
  campaigns: number
  /** Linhas por campanha/dia na moeda da conta; convertidas para BRL só na gravação. */
  insightRows: { campaignId: string; date: string; m: MetricTotals }[]
  daily: Map<string, MetricTotals>
}

/** Intervalo em datas de São Paulo. Presets seguem a semântica da Meta (last_Nd não inclui hoje). */
function resolveRange(days?: number, preset?: Preset): Range {
  const t = todayInBrazil()
  if (preset) {
    switch (preset) {
      case 'today': return { since: t, until: t }
      case 'yesterday': return { since: addDays(t, -1), until: addDays(t, -1) }
      case 'last_7d': return { since: addDays(t, -7), until: addDays(t, -1) }
      case 'last_14d': return { since: addDays(t, -14), until: addDays(t, -1) }
      case 'last_30d': return { since: addDays(t, -30), until: addDays(t, -1) }
      case 'this_month': return { since: `${t.slice(0, 7)}-01`, until: t }
      case 'last_month': {
        const lastOfPrev = addDays(`${t.slice(0, 7)}-01`, -1)
        return { since: `${lastOfPrev.slice(0, 7)}-01`, until: lastOfPrev }
      }
    }
  }
  const n = days ?? 30
  return { since: addDays(t, -(n - 1)), until: t }
}

function normalizeList(raw: string[] | null): string[] {
  const out: string[] = []
  for (const r of raw ?? []) {
    try {
      const act = normalizeActId(r)
      if (!out.includes(act)) out.push(act)
    } catch { /* id inválido em selected_ad_accounts: ignorado */ }
  }
  return out
}

async function loadStores(
  admin: SupabaseClient,
  workspaceId: string | null,
  clientId: string | undefined,
  accountId: string | undefined,
): Promise<Store[]> {
  let q = admin
    .from('agency_clients')
    .select('id, name, workspace_id, selected_ad_accounts, cartpanda_status, cartpanda_store_slug, cartpanda_bearer_token')
    .not('workspace_id', 'is', null)
  if (workspaceId) q = q.eq('workspace_id', workspaceId)
  if (clientId) q = q.eq('id', clientId)
  const { data, error } = await q
  if (error) {
    console.error(`[${FN}] falha ao ler lojas:`, error.message)
    throw new HttpError(500, 'Não foi possível ler as lojas.')
  }
  if (clientId && !data?.length) throw new HttpError(404, 'Loja não encontrada.')

  let stores: Store[] = ((data ?? []) as {
    id: string; name: string | null; workspace_id: string; selected_ad_accounts: string[] | null
    cartpanda_status: string | null; cartpanda_store_slug: string | null; cartpanda_bearer_token: string | null
  }[]).map((c) => ({
    id: c.id,
    name: c.name,
    workspaceId: c.workspace_id,
    accounts: normalizeList(c.selected_ad_accounts),
    cartpanda_status: c.cartpanda_status,
    cartpanda_store_slug: c.cartpanda_store_slug,
    cartpanda_bearer_token: c.cartpanda_bearer_token,
  })).filter((s) => s.accounts.length > 0)

  // A conta pedida só escolhe as lojas; cada loja continua somando todas as
  // contas dela, senão a soma gravada ficaria só com uma conta.
  if (accountId) {
    stores = stores.filter((s) => s.accounts.includes(accountId))
    if (!stores.length) throw new HttpError(404, `A conta ${accountId} não está vinculada a nenhuma loja deste escopo.`)
  }
  return stores
}

/** Erro que não se resolve tentando de novo (perfil, permissão): a conta fica de fora. */
function isConfigError(err: unknown): boolean {
  return err instanceof HttpError && (err.status === 404 || err.status === 409 || err.status === 403)
}

/**
 * Token recusado pela Meta (190/102): marca o perfil para reautorizar. Assim o
 * banner de reconexão aparece e o próximo refresh de outro perfil que enxergue
 * a conta assume ela (syncConnectionAccounts só mantém perfil ativo).
 */
async function markReauth(admin: SupabaseClient, connectionId: string): Promise<void> {
  const { error } = await admin
    .from('fb_connections')
    .update({ status: 'reauth_required' })
    .eq('id', connectionId)
    .eq('status', 'connected')
  if (error) console.error(`[${FN}] falha ao marcar perfil para reautorizar:`, error.message)
}

async function syncAccount(admin: SupabaseClient, workspaceId: string, account: string, range: Range): Promise<AccountResult> {
  const result: AccountResult = {
    workspaceId, account, status: 'synced', reason: null, currency: null, campaigns: 0, insightRows: [], daily: new Map(),
  }

  let token: string
  let connectionId: string
  try {
    const resolved = await getAccountToken(admin, workspaceId, account)
    token = resolved.token
    connectionId = resolved.connectionId
  } catch (err) {
    result.status = isConfigError(err) ? 'skipped' : 'error'
    result.reason = err instanceof HttpError ? err.message : 'Não foi possível resolver o perfil da conta.'
    return result
  }

  try {
    const now = new Date().toISOString()

    const camps = await graphPaged<{ id: string; name?: string; objective?: string; status?: string }>(
      token,
      `${account}/campaigns`,
      {
        fields: 'id,name,objective,status',
        filtering: JSON.stringify([{ field: 'effective_status', operator: 'IN', value: ['ACTIVE', 'PAUSED'] }]),
        limit: 200,
      },
      { maxPages: 25 },
    )
    // Campanha que não entra em `campaigns` some do painel (os insights são
    // ligados à loja por essa tabela). Lista incompleta = conta não sincronizada.
    if (camps.truncated) {
      result.status = 'error'
      result.reason = 'A conta tem mais de 5.000 campanhas ativas ou pausadas; a lista veio incompleta e a conta não foi sincronizada.'
      return result
    }
    const objectiveById = new Map<string, string | undefined>()
    for (const c of camps.data) objectiveById.set(c.id, c.objective)
    if (camps.data.length) {
      const { error } = await admin.from('campaigns').upsert(
        camps.data.map((c) => ({
          id: c.id, account_id: account, name: c.name ?? null, objective: c.objective ?? null,
          status: c.status ?? null, last_updated_at: now,
        })),
        { onConflict: 'id' },
      )
      if (error) console.error(`[${FN}] falha ao gravar campanhas da conta ${account}:`, error.message)
    }
    result.campaigns = camps.data.length

    const ins = await graphPaged<CampaignInsightRow>(
      token,
      `${account}/insights`,
      {
        level: 'campaign',
        fields: 'campaign_id,objective,spend,impressions,clicks,reach,actions,action_values,date_start,account_currency',
        time_increment: 1,
        time_range: JSON.stringify(range),
        limit: 500,
      },
      { maxPages: 30 },
    )
    if (ins.truncated) {
      result.status = 'error'
      result.reason = 'A conta tem dados demais para o período; sincronize um período menor.'
      return result
    }

    for (const row of ins.data) {
      const date = (row.date_start || '').slice(0, 10)
      if (!date || !row.campaign_id) continue
      if (row.account_currency) result.currency = row.account_currency.toUpperCase()
      const m = rowTotals(row, objectiveById.get(row.campaign_id))
      const day = result.daily.get(date) ?? emptyTotals()
      addTotals(day, m)
      result.daily.set(date, day)
      result.insightRows.push({ campaignId: row.campaign_id, date, m })
    }
  } catch (err) {
    result.status = isConfigError(err) ? 'skipped' : 'error'
    result.reason = err instanceof HttpError ? err.message : 'Falha ao ler os dados da Meta.'
    if (!(err instanceof HttpError)) console.error(`[${FN}] erro inesperado na conta ${account}:`, (err as Error)?.message)
    if (err instanceof MetaGraphError && err.fbtraceId) console.warn(`[${FN}] conta ${account}: fbtrace ${err.fbtraceId}`)
    if (err instanceof MetaGraphError && err.isTokenError) await markReauth(admin, connectionId)
    result.daily = new Map()
    result.insightRows = []
  }
  return result
}

/** Cotação mais recente (até `until`) para BRL, por moeda. BRL sempre vale 1. */
async function loadFxToBrl(admin: SupabaseClient, currencies: string[], until: string): Promise<Map<string, number>> {
  const rates = new Map<string, number>([['BRL', 1]])
  const others = [...new Set(currencies)].filter((c) => c !== 'BRL')
  if (!others.length) return rates
  const { data, error } = await admin
    .from('fx_rates')
    .select('currency, rate, date')
    .in('currency', others)
    .lte('date', until)
    .order('date', { ascending: false })
    .limit(400)
  if (error) {
    console.error(`[${FN}] falha ao ler fx_rates:`, error.message)
    return rates
  }
  const dated = new Map<string, string>()
  for (const r of (data ?? []) as { currency: string; rate: number | string; date: string }[]) {
    const v = Number(r.rate)
    if (!rates.has(r.currency) && Number.isFinite(v) && v > 0) {
      rates.set(r.currency, v)
      dated.set(r.currency, r.date)
    }
  }
  // O sync não pode depender de alguém abrir um painel para a cotação existir:
  // sem cotação, ou com a do dia faltando num sync que vai até hoje, busca ao vivo
  // na mesma fonte do front (src/lib/fxRates.ts) e guarda. Se a fonte falhar,
  // segue com a última cotação guardada (ou sem nenhuma, e a loja não é regravada).
  const today = todayInBrazil()
  for (const cur of others) {
    const stale = until >= today && dated.get(cur) !== today
    if (rates.has(cur) && !stale) continue
    const live = await fetchLiveFxToBrl(cur)
    if (live === null) continue
    rates.set(cur, live.rate)
    const { error: upErr } = await admin
      .from('fx_rates')
      .upsert({ date: today, currency: cur, rate: live.rate, source: live.source }, { onConflict: 'date,currency' })
    if (upErr) console.error(`[${FN}] falha ao guardar cotação de ${cur}:`, upErr.message)
  }
  return rates
}

/**
 * Cotação ao vivo para BRL, sem chave. Tenta a AwesomeAPI (a mesma do front) e,
 * se ela recusar o servidor, a taxa de referência do Banco Central Europeu
 * (Frankfurter). Null se as duas falharem.
 */
async function fetchLiveFxToBrl(currency: string): Promise<{ rate: number; source: string } | null> {
  if (!/^[A-Z]{3}$/.test(currency)) return null
  const sources: { source: string; url: string; pick: (b: any) => unknown }[] = [
    {
      source: 'awesomeapi',
      url: `https://economia.awesomeapi.com.br/json/last/${currency}-BRL`,
      pick: (b) => b?.[`${currency}BRL`]?.bid,
    },
    {
      source: 'frankfurter',
      url: `https://api.frankfurter.dev/v1/latest?base=${currency}&symbols=BRL`,
      pick: (b) => b?.rates?.BRL,
    },
  ]
  for (const s of sources) {
    try {
      const res = await fetch(s.url, { signal: AbortSignal.timeout(8_000) })
      if (!res.ok) {
        console.error(`[${FN}] cotação de ${currency}: ${s.source} respondeu ${res.status}`)
        continue
      }
      const rate = Number(s.pick(await res.json()))
      if (Number.isFinite(rate) && rate > 0) return { rate, source: s.source }
      console.error(`[${FN}] cotação de ${currency}: ${s.source} sem valor válido`)
    } catch (err) {
      console.error(`[${FN}] cotação de ${currency}: ${s.source} falhou:`, err instanceof Error ? err.message : 'erro')
    }
  }
  return null
}

/**
 * Grava `insights` por campanha/dia SEMPRE em BRL: o painel soma essa tabela entre
 * contas de moedas diferentes e formata em BRL. Conta sem cotação não é gravada
 * (gravar na moeda dela misturaria moedas na soma) e o motivo volta na resposta.
 */
async function writeInsights(admin: SupabaseClient, r: AccountResult, rates: Map<string, number>): Promise<string | null> {
  if (r.status !== 'synced' || r.insightRows.length === 0) return null
  const currency = r.currency ?? 'BRL'
  const fx = rates.get(currency)
  if (fx === undefined) return `Sem cotação de ${currency} para BRL: insights por campanha não gravados.`

  const now = new Date().toISOString()
  const rows = r.insightRows.map(({ campaignId, date, m }) => {
    const spend = m.spend * fx
    const revenue = m.conversionValue * fx
    return {
      entity_id: campaignId,
      entity_type: 'CAMPAIGN',
      date,
      spend,
      revenue,
      impressions: m.impressions,
      clicks: m.clicks,
      conversions: m.conversions,
      roas: spend > 0 ? revenue / spend : 0,
      cpa: m.conversions > 0 ? spend / m.conversions : 0,
      updated_at: now,
    }
  })
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await admin.from('insights').upsert(rows.slice(i, i + 500), { onConflict: 'entity_id,entity_type,date' })
    if (error) {
      console.error(`[${FN}] falha ao gravar insights da conta ${r.account}:`, error.message)
      return 'Falha ao gravar os insights por campanha.'
    }
  }
  return null
}

async function syncCartPanda(admin: SupabaseClient, store: Store, range: Range): Promise<void> {
  if (store.cartpanda_status !== 'connected' || !store.cartpanda_store_slug || !store.cartpanda_bearer_token) return
  try {
    const url = `https://accounts.cartpanda.com/api/${encodeURIComponent(store.cartpanda_store_slug)}/orders?page=1&limit=250&per_page=250`
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${store.cartpanda_bearer_token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      console.warn(`[${FN}] CartPanda da loja ${store.id} respondeu ${res.status}`)
      return
    }
    const json = await res.json()
    const orders: Record<string, unknown>[] = json?.orders || json?.data || []
    const byDate: Record<string, { revenue: number; approved: number; total: number }> = {}
    for (const o of orders) {
      const date = String(o.created_at || o.confirmed_at || '').split('T')[0]
      if (!date || date < range.since || date > range.until) continue
      const d = (byDate[date] ??= { revenue: 0, approved: 0, total: 0 })
      d.total += 1
      const status = String(o.payment_status || o.financial_status || '').toLowerCase()
      if (status === 'approved' || status === 'paid' || status === 'captured') {
        d.approved += 1
        d.revenue += parseFloat(String(o.total_price || o.total || '0')) || 0
      }
    }
    const now = new Date().toISOString()
    for (const [date, m] of Object.entries(byDate)) {
      await admin
        .from('client_daily_metrics')
        .update({
          cartpanda_revenue: m.revenue,
          cartpanda_orders: m.approved,
          approved_transactions: m.approved,
          transaction_count: m.total,
          updated_at: now,
        })
        .eq('client_id', store.id)
        .eq('date', date)
    }
  } catch (err) {
    console.warn(`[${FN}] CartPanda da loja ${store.id} falhou:`, (err as Error)?.message)
  }
}

interface StoreOutcome {
  client_id: string
  name: string | null
  status: 'written' | 'not_written'
  currency: string | null
  accounts_used: string[]
  reason: string | null
}

async function writeStore(
  admin: SupabaseClient,
  store: Store,
  results: Map<string, AccountResult>,
  range: Range,
  rates: Map<string, number>,
): Promise<StoreOutcome> {
  const out: StoreOutcome = { client_id: store.id, name: store.name, status: 'not_written', currency: null, accounts_used: [], reason: null }
  const mine = store.accounts.map((a) => results.get(`${store.workspaceId}|${a}`)!).filter(Boolean)

  // Soma parcial nunca é gravada: conta pulada (sem perfil, sem permissão,
  // token revogado) ou com erro deixaria o intervalo com números menores.
  const fora = mine.filter((r) => r.status !== 'synced')
  if (fora.length) {
    out.reason = `Não regravada: ${fora.map((r) => `${r.account} (${r.reason ?? 'não lida'})`).join('; ')}. Os dados anteriores foram mantidos.`
    return out
  }

  // Moedas diferentes não podem ser somadas direto: converte para BRL.
  // Conta sem nenhuma linha no período não tem moeda nem valor a converter.
  const currencies = [...new Set(mine.filter((r) => r.daily.size > 0).map((r) => r.currency ?? 'BRL'))]
  if (currencies.length > 1) {
    const missing = currencies.filter((c) => !rates.has(c))
    if (missing.length) {
      out.reason = `Contas em moedas diferentes e sem cotação para ${missing.join(', ')}. Os dados anteriores foram mantidos.`
      return out
    }
    out.currency = 'BRL'
  } else {
    out.currency = currencies[0] ?? null
  }

  const daily = new Map<string, MetricTotals>()
  for (const r of mine) {
    const fx = currencies.length > 1 ? rates.get(r.currency ?? 'BRL') ?? 1 : 1
    for (const [date, m] of r.daily) {
      const d = daily.get(date) ?? emptyTotals()
      addTotals(d, { ...m, spend: m.spend * fx, conversionValue: m.conversionValue * fx })
      daily.set(date, d)
    }
  }

  const now = new Date().toISOString()
  const rows = dateList(range.since, range.until).map((date) => {
    const m = daily.get(date) ?? emptyTotals()
    return {
      client_id: store.id,
      date,
      spend: m.spend,
      impressions: m.impressions,
      clicks: m.clicks,
      reach: m.reach,
      revenue: m.conversionValue,
      orders: m.conversions,
      sessions: m.landingPageViews,
      add_to_cart: m.addToCart,
      checkouts_initiated: m.initiateCheckout,
      updated_at: now,
    }
  })
  const { error } = await admin.from('client_daily_metrics').upsert(rows, { onConflict: 'client_id,date' })
  if (error) {
    console.error(`[${FN}] falha ao gravar métricas da loja ${store.id}:`, error.message)
    out.reason = 'Falha ao gravar as métricas da loja.'
    return out
  }

  await syncCartPanda(admin, store, range)
  out.status = 'written'
  out.accounts_used = mine.map((r) => r.account)
  return out
}

Deno.serve(instrument(FN, async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre
  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST.')
    const admin = createAdminClient()

    const body = await parseBody(req, bodySchema)

    // Interno (service role / X-Internal-Auth) pode sincronizar qualquer workspace; agência só o dela.
    const workspaceId = isInternalRequest(req)
      ? body.workspace_id ?? null
      : (await requireAgency(req, admin, { workspaceId: body.workspace_id })).workspaceId

    const range = resolveRange(body.days, body.date_preset ?? body.datePreset)
    const accountId = body.account_id ?? body.accountId
    const stores = await loadStores(admin, workspaceId, body.client_id, accountId)

    if (!stores.length) {
      return jsonResponse({
        success: true,
        message: 'Nenhuma loja com conta de anúncio vinculada.',
        range, results: [], stores: [], skipped: [],
        clients_synced: 0, accounts_checked: 0, accounts_linked: 0,
        synced_at: new Date().toISOString(),
      })
    }

    // Mesma conta em duas lojas: lê a Meta uma vez só.
    const pairs = new Map<string, { workspaceId: string; account: string }>()
    for (const s of stores) for (const a of s.accounts) pairs.set(`${s.workspaceId}|${a}`, { workspaceId: s.workspaceId, account: a })
    console.log(`[${FN}] ${stores.length} loja(s), ${pairs.size} conta(s), ${range.since} a ${range.until}`)

    const accountResults = await mapPool([...pairs.values()], 3, (p) => syncAccount(admin, p.workspaceId, p.account, range))
    const byKey = new Map(accountResults.map((r) => [`${r.workspaceId}|${r.account}`, r]))

    // Uma leitura de cotação para todas as moedas lidas (insights e soma das lojas).
    const rates = await loadFxToBrl(
      admin,
      accountResults.filter((r) => r.status === 'synced' && r.currency).map((r) => r.currency!),
      range.until,
    )
    const insightNotes = new Map<string, string | null>()
    for (const r of accountResults) insightNotes.set(`${r.workspaceId}|${r.account}`, await writeInsights(admin, r, rates))

    const storeOutcomes: StoreOutcome[] = []
    for (const s of stores) storeOutcomes.push(await writeStore(admin, s, byKey, range, rates))

    const results = accountResults.map((r) => ({
      account: r.account,
      status: r.status,
      reason: r.reason,
      insights_note: insightNotes.get(`${r.workspaceId}|${r.account}`) ?? null,
      campaigns_count: r.campaigns,
      insights_count: r.insightRows.length,
      client_ids: stores.filter((s) => s.workspaceId === r.workspaceId && s.accounts.includes(r.account)).map((s) => s.id),
    }))

    return jsonResponse({
      success: true,
      range,
      results,
      stores: storeOutcomes,
      skipped: results.filter((r) => r.status === 'skipped').map((r) => ({ account: r.account, motivo: r.reason })),
      clients_synced: storeOutcomes.filter((s) => s.status === 'written').length,
      accounts_checked: accountResults.length,
      accounts_linked: accountResults.filter((r) => r.status === 'synced').length,
      synced_at: new Date().toISOString(),
    })
  } catch (err) {
    return errorResponse(err, FN)
  }
}))
