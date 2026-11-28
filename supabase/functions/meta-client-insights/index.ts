// Métricas Meta de uma loja (agency_clients), conta por conta, sem token no navegador.
//
// action 'insights'   → lê a Graph API de cada conta em selected_ad_accounts com o
//                       token do perfil dono da conta (getAccountToken). Agência do
//                       workspace da loja ou cliente do portal ligado à loja.
// action 'set_manual' → ajuste manual do dia em client_daily_metrics (só agência,
//                       perfil não restrito). Antes isso era gravado pelo navegador.
//
// Valores monetários voltam na moeda de cada conta; a conversão para BRL e o
// total da loja ficam no front, que já tem a cotação (fx_rates).

import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  HttpError,
  createAdminClient,
  errorResponse,
  getAccountToken,
  getStoreAccounts,
  graphPaged,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
  requireUser,
  type GraphParams,
  type StoreAccounts,
} from '../_shared/meta.ts'
import {
  DATE_RE,
  addTotals,
  daysBetween,
  emptyTotals,
  mapPool,
  rowTotals,
  todayInBrazil,
  type CampaignInsightRow,
  type MetricTotals,
} from '../_shared/meta-metrics.ts'

const FN = 'meta-client-insights'
const PIXEL_WARNING = 'Contas com o mesmo pixel podem contar a mesma compra; a receita real é a da loja.'
const MAX_RANGE_DAYS = 400

const dateZ = z.string().regex(DATE_RE, 'Data inválida (use AAAA-MM-DD).')
const amountZ = z.number().finite().nonnegative().max(1e12)
const countZ = z.number().int().nonnegative().max(1e9)

const insightsSchema = z.object({
  action: z.literal('insights'),
  client_id: metaZ.uuid,
  date_preset: z.enum(['today', 'yesterday', 'last_7d', 'last_14d', 'last_30d', 'this_month', 'last_month']).optional(),
  since: dateZ.optional(),
  until: dateZ.optional(),
  /** false pula a série diária (painel agregado só precisa do total). */
  daily: z.boolean().optional().default(true),
})

const setManualSchema = z.object({
  action: z.literal('set_manual'),
  client_id: metaZ.uuid,
  values: z
    .object({
      spend: amountZ.optional(),
      revenue: amountZ.optional(),
      orders: countZ.optional(),
      approved_transactions: countZ.optional(),
      transaction_count: countZ.optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length > 0, { message: 'Informe ao menos um valor.' }),
})

const requestSchema = z.discriminatedUnion('action', [insightsSchema, setManualSchema])

type InsightsRequest = z.output<typeof insightsSchema>
type SetManualRequest = z.output<typeof setManualSchema>

interface DailyPoint {
  date: string
  spend: number
  revenue: number
  conversions: number
}

interface AccountInsights {
  account_id: string
  name: string | null
  business_name: string | null
  currency: string
  status: 'ok' | 'sem_perfil' | 'erro'
  error: string | null
  /** true se a Meta tinha mais páginas do que o limite lido. */
  truncated: boolean
  totals: MetricTotals
  daily: DailyPoint[]
}

const TOTAL_FIELDS = 'campaign_id,objective,spend,impressions,clicks,reach,actions,action_values,account_currency'
const DAILY_FIELDS = 'campaign_id,objective,spend,actions,action_values,date_start'

// Loja inexistente e loja sem acesso dão a MESMA resposta: quem chama não
// descobre se um client_id existe.
const SEM_ACESSO = 'Você não tem acesso a esta loja.'

/** Lê a loja só depois de validar a sessão. Loja inexistente vira o mesmo 403 do sem acesso. */
async function loadStoreForUser(admin: SupabaseClient, clientId: string): Promise<StoreAccounts> {
  try {
    return await getStoreAccounts(admin, clientId)
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw new HttpError(403, SEM_ACESSO)
    throw err
  }
}

/** Agência do workspace da loja; 403 genérico se não for (qualquer motivo). */
async function requireStoreAgency(req: Request, admin: SupabaseClient, store: StoreAccounts, write: boolean): Promise<void> {
  try {
    await requireAgency(req, admin, { workspaceId: store.workspaceId, write })
  } catch (err) {
    if (err instanceof HttpError && err.status === 403) throw new HttpError(403, write ? 'Seu perfil não pode alterar as métricas desta loja.' : SEM_ACESSO)
    throw err
  }
}

/** Agência do workspace da loja ou cliente do portal ligado a ela. */
async function authorizeStoreRead(req: Request, admin: SupabaseClient, userId: string, store: StoreAccounts): Promise<void> {
  try {
    await requireStoreAgency(req, admin, store, false)
    return
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 403) throw err
  }

  const { data, error } = await admin
    .from('team_members')
    .select('id')
    .eq('user_id', userId)
    .eq('status', 'active')
    .eq('workspace_id', store.workspaceId)
    .eq('linked_client_id', store.clientId)
    .limit(1)
  if (error) {
    console.error(`[${FN}] falha ao ler vínculo do portal:`, error.message)
    throw new HttpError(500, 'Não foi possível verificar seu acesso. Tente de novo.')
  }
  if (!data?.length) throw new HttpError(403, SEM_ACESSO)
}

function rangeParams(body: InsightsRequest): GraphParams {
  if (body.since || body.until) {
    if (!body.since || !body.until) throw new HttpError(400, 'Informe since e until juntos.')
    if (body.since > body.until) throw new HttpError(400, 'A data inicial é depois da final.')
    if (daysBetween(body.since, body.until) > MAX_RANGE_DAYS) {
      throw new HttpError(400, `Período máximo de ${MAX_RANGE_DAYS} dias.`)
    }
    return { time_range: JSON.stringify({ since: body.since, until: body.until }) }
  }
  return { date_preset: body.date_preset ?? 'last_7d' }
}

async function readAccount(
  admin: SupabaseClient,
  store: StoreAccounts,
  actId: string,
  meta: { name: string | null; business_name: string | null; currency: string | null } | undefined,
  range: GraphParams,
  withDaily: boolean,
): Promise<AccountInsights> {
  const result: AccountInsights = {
    account_id: actId,
    name: meta?.name ?? null,
    business_name: meta?.business_name ?? null,
    currency: (meta?.currency || 'BRL').toUpperCase(),
    status: 'ok',
    error: null,
    truncated: false,
    totals: emptyTotals(),
    daily: [],
  }

  let token: string
  try {
    token = (await getAccountToken(admin, store.workspaceId, actId)).token
  } catch (err) {
    result.status = err instanceof HttpError && (err.status === 404 || err.status === 409) ? 'sem_perfil' : 'erro'
    result.error = err instanceof HttpError ? err.message : 'Não foi possível resolver o perfil da conta.'
    return result
  }

  try {
    const totalsPage = await graphPaged<CampaignInsightRow>(
      token,
      `${actId}/insights`,
      { level: 'campaign', fields: TOTAL_FIELDS, limit: 500, ...range },
      { maxPages: 10 },
    )
    result.truncated = totalsPage.truncated
    for (const row of totalsPage.data) {
      if (!meta?.currency && row.account_currency) result.currency = row.account_currency.toUpperCase()
      addTotals(result.totals, rowTotals(row))
    }

    if (withDaily) {
      const dailyPage = await graphPaged<CampaignInsightRow>(
        token,
        `${actId}/insights`,
        { level: 'campaign', fields: DAILY_FIELDS, time_increment: 1, limit: 500, ...range },
        { maxPages: 20 },
      )
      result.truncated = result.truncated || dailyPage.truncated
      const byDate = new Map<string, DailyPoint>()
      for (const row of dailyPage.data) {
        const date = (row.date_start || '').slice(0, 10)
        if (!date) continue
        const m = rowTotals(row)
        const p = byDate.get(date) ?? { date, spend: 0, revenue: 0, conversions: 0 }
        p.spend += m.spend
        p.revenue += m.conversionValue
        p.conversions += m.conversions
        byDate.set(date, p)
      }
      result.daily = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
    }
  } catch (err) {
    result.status = 'erro'
    result.error = err instanceof HttpError ? err.message : 'Falha ao ler os dados da Meta.'
    result.totals = emptyTotals()
    result.daily = []
    if (!(err instanceof HttpError)) console.error(`[${FN}] erro inesperado na conta ${actId}:`, (err as Error)?.message)
  }
  return result
}

async function readInsights(req: Request, admin: SupabaseClient, body: InsightsRequest) {
  const user = await requireUser(req, admin)
  const range = rangeParams(body)
  const store = await loadStoreForUser(admin, body.client_id)
  await authorizeStoreRead(req, admin, user.id, store)

  if (store.accounts.length === 0) {
    return { client_id: store.clientId, accounts: [] as AccountInsights[], warning: null }
  }

  const { data: rows, error } = await admin
    .from('ad_accounts')
    .select('account_id, name, business_name, currency')
    .eq('workspace_id', store.workspaceId)
    .in('account_id', store.accounts)
  if (error) {
    console.error(`[${FN}] falha ao ler ad_accounts:`, error.message)
    throw new HttpError(500, 'Não foi possível ler as contas da loja.')
  }
  const metaByAccount = new Map(
    ((rows ?? []) as { account_id: string; name: string | null; business_name: string | null; currency: string | null }[])
      .map((r) => [r.account_id, r]),
  )

  const accounts = await mapPool(store.accounts, 4, (act) =>
    readAccount(admin, store, act, metaByAccount.get(act), range, body.daily))

  return {
    client_id: store.clientId,
    accounts,
    warning: store.accounts.length > 1 ? PIXEL_WARNING : null,
  }
}

async function setManual(req: Request, admin: SupabaseClient, body: SetManualRequest) {
  await requireUser(req, admin)
  const store = await loadStoreForUser(admin, body.client_id)
  await requireStoreAgency(req, admin, store, true)

  const date = todayInBrazil()
  const { error } = await admin
    .from('client_daily_metrics')
    .upsert(
      { client_id: store.clientId, date, ...body.values, updated_at: new Date().toISOString() },
      { onConflict: 'client_id,date' },
    )
  if (error) {
    console.error(`[${FN}] falha ao gravar ajuste manual:`, error.message)
    throw new HttpError(500, 'Não foi possível salvar o ajuste.')
  }
  return { ok: true, client_id: store.clientId, date }
}

Deno.serve(instrument(FN, async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre
  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST.')
    const body = await parseBody(req, requestSchema)
    const admin = createAdminClient()
    if (body.action === 'insights') return jsonResponse(await readInsights(req, admin, body))
    return jsonResponse(await setManual(req, admin, body))
  } catch (err) {
    return errorResponse(err, FN)
  }
}))
