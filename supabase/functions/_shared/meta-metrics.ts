// Leitura das linhas de insights da Graph API (nível campanha) em números.
// Usado por meta-client-insights (painel) e sync-meta-campaigns (gravação
// diária), para que painel e banco contem conversão do mesmo jeito.

export interface MetaAction {
  action_type?: string
  value?: string | number
}

export interface CampaignInsightRow {
  campaign_id?: string
  campaign_name?: string
  objective?: string
  spend?: string | number
  impressions?: string | number
  clicks?: string | number
  reach?: string | number
  actions?: MetaAction[]
  action_values?: MetaAction[]
  date_start?: string
  account_currency?: string
}

export interface MetricTotals {
  spend: number
  impressions: number
  clicks: number
  reach: number
  conversions: number
  conversionValue: number
  addToCart: number
  initiateCheckout: number
  landingPageViews: number
}

export function emptyTotals(): MetricTotals {
  return {
    spend: 0, impressions: 0, clicks: 0, reach: 0, conversions: 0,
    conversionValue: 0, addToCart: 0, initiateCheckout: 0, landingPageViews: 0,
  }
}

export function addTotals(target: MetricTotals, m: MetricTotals): void {
  target.spend += m.spend
  target.impressions += m.impressions
  target.clicks += m.clicks
  target.reach += m.reach
  target.conversions += m.conversions
  target.conversionValue += m.conversionValue
  target.addToCart += m.addToCart
  target.initiateCheckout += m.initiateCheckout
  target.landingPageViews += m.landingPageViews
}

function toNumber(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '0'))
  return Number.isFinite(n) ? n : 0
}

function toInt(v: unknown): number {
  return Math.trunc(toNumber(v))
}

/**
 * Tipos de ação que contam como conversão, em ordem de preferência, pelo
 * objetivo da campanha. A Meta repete a mesma compra em vários action_types
 * (purchase, omni_purchase, offsite_conversion.fb_pixel_purchase): só o
 * primeiro que aparecer entra na conta, para não contar 2 ou 3 vezes.
 */
export function conversionTypes(objective?: string | null): string[] {
  const o = (objective || '').toUpperCase()
  if (o.includes('SALE') || o.includes('PURCHASE')) {
    return ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase']
  }
  if (o.includes('LEAD')) return ['lead', 'onsite_lead', 'leadgen_grouped']
  return ['purchase', 'omni_purchase', 'lead', 'onsite_lead']
}

function actionCount(list: MetaAction[] | undefined, type: string): number {
  const found = (list ?? []).find((a) => a.action_type === type)
  return found ? toInt(found.value) : 0
}

/** Números de uma linha de insights. `objective` da campanha tem prioridade sobre o da linha. */
export function rowTotals(row: CampaignInsightRow, objective?: string | null): MetricTotals {
  const types = conversionTypes(objective ?? row.objective)

  let conversions = 0
  for (const t of types) {
    const c = actionCount(row.actions, t)
    if (c > 0) {
      conversions = c
      break
    }
  }

  let conversionValue = 0
  for (const t of types) {
    const found = (row.action_values ?? []).find((a) => a.action_type === t)
    if (found) {
      conversionValue = toNumber(found.value)
      break
    }
  }

  return {
    spend: toNumber(row.spend),
    impressions: toInt(row.impressions),
    clicks: toInt(row.clicks),
    reach: toInt(row.reach),
    conversions,
    conversionValue,
    addToCart: actionCount(row.actions, 'add_to_cart'),
    initiateCheckout: actionCount(row.actions, 'initiate_checkout'),
    landingPageViews: actionCount(row.actions, 'landing_page_view'),
  }
}

// ─────────────────────────── datas ───────────────────────────

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** Data de hoje no fuso de São Paulo (YYYY-MM-DD), o mesmo que o painel usa. */
export function todayInBrazil(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export function daysBetween(since: string, until: string): number {
  return Math.round((Date.parse(`${until}T12:00:00Z`) - Date.parse(`${since}T12:00:00Z`)) / 86_400_000)
}

/** Lista de datas de `since` até `until`, inclusive. */
export function dateList(since: string, until: string): string[] {
  const out: string[] = []
  for (let d = since; d <= until; d = addDays(d, 1)) out.push(d)
  return out
}

// ─────────────────────────── concorrência ───────────────────────────

/** Map com no máximo `limit` promessas ao mesmo tempo (evita estourar o limite da Meta). */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}
