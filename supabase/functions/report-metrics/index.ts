// Edge function: report-metrics
// Relatório leve de uma conta de anúncio num período (level=account, 1 request).
// Vai direto na Graph API, sem gravar no banco. Exige login da agência; o token
// é o do perfil dono da conta (_shared/meta.ts), nunca vem do body.
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD.')

const bodySchema = z
  .object({
    accountId: metaZ.actId,
    since: dia,
    until: dia,
    workspace_id: metaZ.uuid.nullish(),
  })
  .refine((b) => b.since <= b.until, { message: 'since não pode ser depois de until.', path: ['since'] })

interface MetaAction {
  action_type: string
  value?: string
}

interface InsightRow {
  spend?: string
  clicks?: string
  impressions?: string
  actions?: MetaAction[]
  action_values?: MetaAction[]
}

function countFirstAvailable(actions: MetaAction[] | undefined, preferredTypes: string[]): number {
  if (!Array.isArray(actions)) return 0
  for (const type of preferredTypes) {
    const found = actions.find((a) => a.action_type === type)
    if (found) return parseFloat(found.value || '0')
  }
  return 0
}

Deno.serve(instrument('report-metrics', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)

    const json = await graph<{ data?: InsightRow[] }>(token, `${body.accountId}/insights`, {
      level: 'account',
      time_range: JSON.stringify({ since: body.since, until: body.until }),
      fields: 'spend,clicks,impressions,actions,action_values,purchase_roas',
    })

    let spend = 0, clicks = 0, impressions = 0, purchases = 0, revenue = 0, landingPageViews = 0
    for (const row of json.data ?? []) {
      spend += parseFloat(row.spend || '0')
      clicks += parseInt(row.clicks || '0')
      impressions += parseInt(row.impressions || '0')
      purchases += countFirstAvailable(row.actions, ['omni_purchase', 'purchase'])
      landingPageViews += countFirstAvailable(row.actions, ['landing_page_view'])
      if (Array.isArray(row.action_values)) {
        const purchaseValue = row.action_values.find((v) => v.action_type === 'omni_purchase')
          || row.action_values.find((v) => v.action_type === 'purchase')
        if (purchaseValue) revenue += parseFloat(purchaseValue.value || '0')
      }
    }

    return jsonResponse({
      spend,
      revenue,
      purchases,
      clicks,
      impressions,
      landingPageViews,
      cpa: purchases > 0 ? spend / purchases : 0,
      ticket: purchases > 0 ? revenue / purchases : 0,
      roas: spend > 0 ? revenue / spend : 0,
      convRate: landingPageViews > 0 ? (purchases / landingPageViews) * 100 : 0,
    })
  } catch (err) {
    return errorResponse(err, 'report-metrics')
  }
}))
