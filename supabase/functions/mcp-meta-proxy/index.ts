// mcp-meta-proxy — proxy de Meta Ads para o MCP do sistema.
//
// Autenticação dupla (igual ao mcp-shopify-proxy):
//   1) Authorization: Bearer <JWT do usuário no Supabase>
//   2) X-Lever-MCP-Secret + X-Lever-User-Email   (servidor MCP, S2S)
// Visibilidade: equipe da agência do MESMO workspace da loja, ou usuário do
// portal ligado à loja (linked_client_id). Token da Meta: resolvido por conta
// em _shared/meta.ts (perfil dono de cada conta), nunca sai daqui.
//
// Actions:
//   POST { action: 'campaigns', client_id, date_preset?, status? }
//     → campanhas de TODAS as contas da loja (selected_ad_accounts); conta sem
//       perfil conectado entra em `skipped` com o motivo.
//   POST { action: 'anomalies', client_id }
//   POST { action: 'campaign_history', client_id, campaign_id?, days? }
//
// verify_jwt desligado na plataforma; a autenticação é feita aqui.

import { instrument } from "../_shared/logger.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders } from '../_shared/cors.ts';
import {
  createAdminClient,
  getAccountToken,
  getStoreAccounts,
  graph,
  HttpError,
  metaZ,
  timingSafeEqual,
} from '../_shared/meta.ts';

// ── Shared auth (mirrors mcp-shopify-proxy) ─────────────────────────────────

let _cachedInternalSecret: string | null = null;
async function loadInternalSecret(): Promise<string> {
  if (_cachedInternalSecret) return _cachedInternalSecret;
  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );
  const { data, error } = await admin.rpc('get_lever_mcp_internal_secret');
  if (error) throw new Error(`secret fetch: ${error.message}`);
  if (!data) throw new Error('lever_mcp_internal_secret not in Vault');
  _cachedInternalSecret = data as string;
  return _cachedInternalSecret;
}

async function isEmailAllowed(email: string): Promise<boolean> {
  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );
  const { data, error } = await admin.rpc('mcp_oauth_is_allowed', { p_email: email.toLowerCase() });
  if (error) throw new Error(`allowlist check: ${error.message}`);
  return !!data;
}

type Identity = { email: string };

async function authenticate(req: Request): Promise<Identity> {
  const mcpSecret = req.headers.get('X-Lever-MCP-Secret');
  const mcpEmail = req.headers.get('X-Lever-User-Email');

  if (mcpSecret && mcpEmail) {
    const expected = await loadInternalSecret();
    if (!timingSafeEqual(mcpSecret, expected)) {
      throw Object.assign(new Error('Invalid X-Lever-MCP-Secret'), { status: 401 });
    }
    if (!(await isEmailAllowed(mcpEmail))) {
      throw Object.assign(new Error(`Email ${mcpEmail} not in MCP allowlist`), { status: 403 });
    }
    return { email: mcpEmail.toLowerCase() };
  }

  const auth = req.headers.get('Authorization');
  const jwt = auth?.replace(/^Bearer\s+/i, '') ?? null;
  if (!jwt) throw Object.assign(new Error('Missing auth'), { status: 401 });

  const { data: u, error: uErr } = await createAdminClient().auth.getUser(jwt);
  if (uErr || !u.user?.email) throw Object.assign(new Error('Invalid JWT'), { status: 401 });
  return { email: u.user.email.toLowerCase() };
}

// ── Visibilidade da loja ────────────────────────────────────────────────────

type VisibleStore = { name: string | null; workspaceId: string; accounts: string[] };

async function getVisibleStore(email: string, clientId: unknown): Promise<VisibleStore> {
  if (!metaZ.uuid.safeParse(clientId).success) throw new HttpError(400, 'client_id inválido.');
  const id = clientId as string;
  const admin = createAdminClient();

  // ilike sem curinga: escapa % e _ do e-mail.
  const pattern = email.replace(/[\\%_]/g, (c) => `\\${c}`);
  const { data: members, error: tmErr } = await admin
    .from('team_members')
    .select('workspace_id, user_type, linked_client_id')
    .ilike('email', pattern)
    .eq('status', 'active');
  if (tmErr) throw new HttpError(500, 'Não foi possível verificar o acesso.');
  if (!members || members.length === 0) throw new HttpError(403, `E-mail ${email} não está na equipe.`);

  const store = await getStoreAccounts(admin, id);
  const { data: flags, error: fErr } = await admin
    .from('agency_clients')
    .select('is_internal, is_archived')
    .eq('id', id)
    .maybeSingle();
  if (fErr) throw new HttpError(500, 'Não foi possível ler a loja.');
  if (flags?.is_internal || flags?.is_archived) throw new HttpError(403, 'Loja não visível.');

  const allowed = (members as { workspace_id: string | null; user_type: string | null; linked_client_id: string | null }[]).some((m) =>
    ((m.user_type === null || m.user_type === 'agency') && m.workspace_id === store.workspaceId) ||
    (m.user_type === 'client' && m.linked_client_id === id)
  );
  if (!allowed) throw new HttpError(403, 'Loja não visível para este usuário.');
  if (store.accounts.length === 0) throw new HttpError(400, `A loja ${store.name ?? ''} não tem contas de anúncio vinculadas.`);

  return { name: store.name, workspaceId: store.workspaceId, accounts: store.accounts };
}

// ── Action: anomalies (RISK / OPPORTUNITY / CREATIVE — last day vs prev 3d avg) ──

async function handleAnomalies(email: string, body: any) {
  const { client_id } = body;
  if (!client_id) throw Object.assign(new Error('client_id obrigatório'), { status: 400 });
  const store = await getVisibleStore(email, client_id);
  const accountIds = store.accounts.map((a) => a.replace(/^act_/, ''));

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { db: { schema: 'ads' } },
  );

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = today.toISOString().split('T')[0];
  const threeDaysAgo = new Date(today);
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
  const threeDaysAgoStr = threeDaysAgo.toISOString().split('T')[0];

  const { data: campaigns } = await admin
    .from('campaigns').select('id, name, status').in('account_id', accountIds).in('status', ['ACTIVE', 'PAUSED']);

  if (!campaigns || campaigns.length === 0) {
    return { client: store.name, ad_account: store.accounts[0], ad_accounts: store.accounts, anomalies: [], summary: { total: 0, risks: 0, opportunities: 0, critical: 0 } };
  }

  const campaignIds = campaigns.map((c: any) => c.id);
  const { data: insightsData } = await admin
    .from('insights').select('*')
    .in('entity_id', campaignIds).eq('entity_type', 'CAMPAIGN')
    .gte('date', threeDaysAgoStr).lte('date', todayStr);

  const byCampaign: Record<string, { today: any[]; prev: any[] }> = {};
  (insightsData || []).forEach((ins: any) => {
    const id = ins.entity_id;
    if (!byCampaign[id]) byCampaign[id] = { today: [], prev: [] };
    if (ins.date === todayStr) byCampaign[id].today.push(ins);
    else byCampaign[id].prev.push(ins);
  });

  const sum = (list: any[]) => list.reduce((acc, i) => ({
    spend: acc.spend + (typeof i.spend === 'string' ? parseFloat(i.spend.replace('R$', '').replace('.', '').replace(',', '.')) : parseFloat(i.spend) || 0),
    conversions: acc.conversions + (parseInt(i.conversions) || 0),
    clicks: acc.clicks + (parseInt(i.clicks) || 0),
  }), { spend: 0, conversions: 0, clicks: 0 });

  const anomalies: any[] = [];
  const threshold = 20;

  for (const cId of Object.keys(byCampaign)) {
    const camp = campaigns.find((c: any) => c.id === cId);
    if (!camp) continue;
    const t = sum(byCampaign[cId].today);
    const p = sum(byCampaign[cId].prev);
    const avgP = { spend: p.spend / 3, conversions: p.conversions / 3, clicks: p.clicks / 3 };

    const tCPA = t.conversions > 0 ? t.spend / t.conversions : null;
    const aCPA = avgP.conversions > 0 ? avgP.spend / avgP.conversions : null;
    const tROAS = t.conversions > 0 && t.spend > 0 ? (t.conversions * 50) / t.spend : null;
    const aROAS = avgP.conversions > 0 && avgP.spend > 0 ? (avgP.conversions * 50) / avgP.spend : null;

    if (tCPA && aCPA && tCPA > aCPA) {
      const cp = ((tCPA - aCPA) / aCPA) * 100;
      if (cp >= threshold) anomalies.push({
        type: 'RISK', severity: cp >= 50 ? 'CRITICAL' : cp >= 30 ? 'HIGH' : 'MEDIUM',
        message: `CPA +${cp.toFixed(1)}% em "${camp.name}"`,
        campaign_id: cId, campaign_name: camp.name,
        metric: 'CPA', current: tCPA, baseline: aCPA, change_pct: cp,
      });
    }
    if (tROAS && aROAS && tROAS < aROAS) {
      const cp = ((aROAS - tROAS) / aROAS) * 100;
      if (cp >= threshold) anomalies.push({
        type: 'RISK', severity: cp >= 50 ? 'CRITICAL' : cp >= 30 ? 'HIGH' : 'MEDIUM',
        message: `ROAS -${cp.toFixed(1)}% em "${camp.name}"`,
        campaign_id: cId, campaign_name: camp.name,
        metric: 'ROAS', current: tROAS, baseline: aROAS, change_pct: -cp,
      });
    }
    if (tROAS && aROAS && tROAS > aROAS) {
      const cp = ((tROAS - aROAS) / aROAS) * 100;
      if (cp >= threshold) anomalies.push({
        type: 'OPPORTUNITY', severity: cp >= 50 ? 'HIGH' : 'MEDIUM',
        message: `ROAS +${cp.toFixed(1)}% em "${camp.name}"`,
        campaign_id: cId, campaign_name: camp.name,
        metric: 'ROAS', current: tROAS, baseline: aROAS, change_pct: cp,
      });
    }
  }

  anomalies.sort((a, b) => ({ CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 } as any)[b.severity] - ({ CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 } as any)[a.severity]);

  return {
    client: store.name,
    ad_account: store.accounts[0],
    ad_accounts: store.accounts,
    anomalies,
    summary: {
      total: anomalies.length,
      risks: anomalies.filter(a => a.type === 'RISK').length,
      opportunities: anomalies.filter(a => a.type === 'OPPORTUNITY').length,
      critical: anomalies.filter(a => a.severity === 'CRITICAL').length,
    },
  };
}

// ── Action: campaign_history (daily insights for N days) ────────────────────

async function handleCampaignHistory(email: string, body: any) {
  const { client_id, campaign_id } = body;
  const days = Math.min(Math.max(parseInt(body.days ?? 30) || 30, 1), 365);
  if (campaign_id !== undefined && !/^\d{1,32}$/.test(String(campaign_id))) throw new HttpError(400, 'campaign_id inválido.');
  if (!client_id) throw Object.assign(new Error('client_id obrigatório'), { status: 400 });
  const store = await getVisibleStore(email, client_id);
  const accountIds = store.accounts.map((a) => a.replace(/^act_/, ''));

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { db: { schema: 'ads' } },
  );

  const endDate = new Date();
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);
  const startStr = startDate.toISOString().split('T')[0];
  const endStr = endDate.toISOString().split('T')[0];

  let q = admin.from('insights')
    .select('date, spend, impressions, clicks, conversions, entity_id')
    .eq('entity_type', 'CAMPAIGN')
    .gte('date', startStr).lte('date', endStr)
    .order('date', { ascending: true });

  // Só campanhas das contas da loja (inclusive quando vem campaign_id).
  const { data: camps } = await admin.from('campaigns').select('id').in('account_id', accountIds);
  const campIds = (camps || []).map((c: any) => String(c.id));
  if (campaign_id && !campIds.includes(String(campaign_id))) throw new HttpError(404, 'Campanha não encontrada nas contas desta loja.');
  if (campIds.length === 0) return { client: store.name, days: [], summary: { total_spend: 0, total_conversions: 0 } };
  q = campaign_id ? q.eq('entity_id', String(campaign_id)) : q.in('entity_id', campIds);

  const { data, error } = await q;
  if (error) throw new Error(error.message);

  const byDate: Record<string, any> = {};
  for (const i of (data || [])) {
    const d = i.date;
    if (!byDate[d]) byDate[d] = { date: d, spend: 0, impressions: 0, clicks: 0, conversions: 0 };
    const sp = typeof i.spend === 'string' ? parseFloat(String(i.spend).replace('R$', '').replace('.', '').replace(',', '.')) : parseFloat(i.spend) || 0;
    byDate[d].spend += sp;
    byDate[d].impressions += parseInt(i.impressions) || 0;
    byDate[d].clicks += parseInt(i.clicks) || 0;
    byDate[d].conversions += parseInt(i.conversions) || 0;
  }

  const days_arr = Object.values(byDate).map((d: any) => ({
    ...d,
    ctr: d.impressions > 0 ? Number(((d.clicks / d.impressions) * 100).toFixed(2)) : null,
    cpc: d.clicks > 0 ? Number((d.spend / d.clicks).toFixed(2)) : null,
    cpa: d.conversions > 0 ? Number((d.spend / d.conversions).toFixed(2)) : null,
    roas_est: d.spend > 0 && d.conversions > 0 ? Number(((d.conversions * 50) / d.spend).toFixed(2)) : null,
  }));

  const tot_spend = days_arr.reduce((s: number, d: any) => s + d.spend, 0);
  const tot_conv = days_arr.reduce((s: number, d: any) => s + d.conversions, 0);

  return {
    client: store.name,
    campaign_id: campaign_id ?? null,
    period: `${startStr} → ${endStr}`,
    days: days_arr,
    summary: {
      days_with_data: days_arr.length,
      total_spend: Number(tot_spend.toFixed(2)),
      total_conversions: tot_conv,
      avg_cpa: tot_conv > 0 ? Number((tot_spend / tot_conv).toFixed(2)) : null,
      avg_roas_est: tot_spend > 0 && tot_conv > 0 ? Number(((tot_conv * 50) / tot_spend).toFixed(2)) : null,
    },
  };
}

// ── Action: campaigns ───────────────────────────────────────────────────────

const DATE_PRESETS = new Set(['today', 'yesterday', 'last_3d', 'last_7d', 'last_14d', 'last_30d', 'this_month', 'last_month']);

async function handleCampaigns(email: string, body: any) {
  const { client_id, status } = body;
  const date_preset = body.date_preset ?? 'last_7d';
  if (!DATE_PRESETS.has(date_preset)) throw new HttpError(400, 'date_preset inválido.');
  if (status !== undefined && !/^[A-Z_]+(,[A-Z_]+)*$/.test(String(status))) throw new HttpError(400, 'status inválido.');

  const store = await getVisibleStore(email, client_id);
  const admin = createAdminClient();

  const fields = [
    'id',
    'name',
    'status',
    'effective_status',
    'objective',
    'daily_budget',
    'lifetime_budget',
    `insights.date_preset(${date_preset}){spend,impressions,clicks,ctr,cpc,actions,action_values,reach,frequency}`,
  ].join(',');
  const filtering = status
    ? JSON.stringify([{ field: 'effective_status', operator: 'IN', value: String(status).split(',') }])
    : undefined;

  // Cada conta com o token do próprio perfil; uma conta com problema não derruba as outras.
  const skipped: { account_id: string; reason: string }[] = [];
  const perAccount = await Promise.all(store.accounts.map(async (act) => {
    try {
      const { token } = await getAccountToken(admin, store.workspaceId, act);
      const data = await graph<{ data?: any[] }>(token, `${act}/campaigns`, { fields, limit: 100, filtering });
      return (data.data || []).map((c: any) => ({ ...c, ad_account_id: act }));
    } catch (err) {
      skipped.push({ account_id: act, reason: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }));

  const campaigns = perAccount.flat().map((c: any) => {
    const ins = c.insights?.data?.[0] ?? {};
    const purchases = (ins.actions || []).find((a: any) => a.action_type === 'purchase')?.value;
    const purchaseValue = (ins.action_values || []).find((a: any) => a.action_type === 'purchase')?.value;
    return {
      id: c.id,
      ad_account_id: c.ad_account_id,
      name: c.name,
      status: c.status,
      effective_status: c.effective_status,
      objective: c.objective,
      daily_budget_cents: c.daily_budget ? parseInt(c.daily_budget) : null,
      lifetime_budget_cents: c.lifetime_budget ? parseInt(c.lifetime_budget) : null,
      spend: ins.spend ? parseFloat(ins.spend) : 0,
      impressions: ins.impressions ? parseInt(ins.impressions) : 0,
      clicks: ins.clicks ? parseInt(ins.clicks) : 0,
      ctr: ins.ctr ? parseFloat(ins.ctr) : 0,
      cpc: ins.cpc ? parseFloat(ins.cpc) : 0,
      reach: ins.reach ? parseInt(ins.reach) : 0,
      frequency: ins.frequency ? parseFloat(ins.frequency) : 0,
      purchases: purchases ? parseInt(purchases) : 0,
      revenue: purchaseValue ? parseFloat(purchaseValue) : 0,
      roas: ins.spend && purchaseValue ? Number((parseFloat(purchaseValue) / parseFloat(ins.spend)).toFixed(2)) : null,
    };
  });

  if (campaigns.length === 0 && skipped.length === store.accounts.length) {
    throw new HttpError(409, `Nenhuma conta da loja pôde ser lida: ${skipped.map((s) => `${s.account_id}: ${s.reason}`).join(' | ')}`);
  }

  return {
    client: store.name,
    ad_account: store.accounts[0],
    ad_accounts: store.accounts,
    date_preset,
    campaigns,
    skipped,
    // Contas com o mesmo pixel podem contar a mesma compra; a receita real é a da loja.
    totals: {
      spend: Number(campaigns.reduce((s: number, c: any) => s + c.spend, 0).toFixed(2)),
      revenue: Number(campaigns.reduce((s: number, c: any) => s + c.revenue, 0).toFixed(2)),
      purchases: campaigns.reduce((s: number, c: any) => s + c.purchases, 0),
    },
  };
}

Deno.serve(instrument("mcp-meta-proxy", async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const identity = await authenticate(req);
    const body = await req.json();
    const action = body.action;

    let result: any;
    switch (action) {
      case 'campaigns': result = await handleCampaigns(identity.email, body); break;
      case 'anomalies': result = await handleAnomalies(identity.email, body); break;
      case 'campaign_history': result = await handleCampaignHistory(identity.email, body); break;
      default: throw Object.assign(new Error(`Action desconhecida: "${action}". Use campaigns, anomalies, campaign_history.`), { status: 400 });
    }

    return new Response(JSON.stringify({ success: true, data: result, actor: identity.email }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    const status = err instanceof HttpError ? err.status : (err?.status ?? 500);
    const msg = status >= 500 && !(err instanceof HttpError) ? 'Erro interno. Tente de novo em instantes.' : (err instanceof Error ? err.message : String(err));
    if (status >= 500) console.error('[mcp-meta-proxy] erro:', err instanceof Error ? err.message : String(err));
    return new Response(JSON.stringify({ error: msg }), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}));
