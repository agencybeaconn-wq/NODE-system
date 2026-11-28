import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useDashboard } from '@/contexts/DashboardContext';
import { getFxRates } from '@/lib/fxRates';

export interface ClientMetrics {
    totalSpend: number;
    totalConversions: number;
    totalConversionValue: number;
    totalImpressions: number;
    totalClicks: number;
    totalReach: number;
    totalAddToCart: number;
    totalInitiateCheckout: number;
    totalPageViews: number;
    roas: number;
    cpc: number;
    ctr: number;
    cpa: number;
}

export interface DailyBreakdown {
    date: string; // YYYY-MM-DD
    spend: number;
    revenue: number;
    conversions: number;
}

/** Uma conta de anúncio da loja, já convertida para BRL. */
export interface AccountBreakdown {
    accountId: string;
    name: string | null;
    businessName: string | null;
    /** Moeda original da conta (os valores abaixo já estão em BRL). */
    currency: string;
    status: 'ok' | 'sem_perfil' | 'erro';
    error: string | null;
    truncated: boolean;
    spend: number;
    conversionValue: number;
    conversions: number;
    impressions: number;
    clicks: number;
    roas: number;
}

export interface StoreMetaInsights {
    accounts: AccountBreakdown[];
    totals: ClientMetrics;
    daily: DailyBreakdown[];
    /** Aviso do pixel compartilhado quando a loja tem mais de uma conta. */
    warning: string | null;
    /** Primeira moeda diferente de BRL com gasto (usada para converter CartPanda). */
    dominantCurrency: string;
    dominantFx: number;
}

interface UseClientMetricsOptions {
    clientId: string | null;
    datePreset?: 'last_7d' | 'last_30d' | 'this_month' | 'today';
    startDate?: string;
    endDate?: string;
}

const INITIAL_METRICS: ClientMetrics = {
    totalSpend: 0,
    totalConversions: 0,
    totalConversionValue: 0,
    totalImpressions: 0,
    totalClicks: 0,
    totalReach: 0,
    totalAddToCart: 0,
    totalInitiateCheckout: 0,
    totalPageViews: 0,
    roas: 0,
    cpc: 0,
    ctr: 0,
    cpa: 0,
};

// Formato devolvido pela edge meta-client-insights (valores na moeda da conta).
interface EdgeAccount {
    account_id: string;
    name: string | null;
    business_name: string | null;
    currency: string;
    status: 'ok' | 'sem_perfil' | 'erro';
    error: string | null;
    truncated: boolean;
    totals: {
        spend: number; impressions: number; clicks: number; reach: number; conversions: number;
        conversionValue: number; addToCart: number; initiateCheckout: number; landingPageViews: number;
    };
    daily: DailyBreakdown[];
}

/** Mensagem real de erro de uma edge (o corpo de erro vem em error.context). */
async function invokeErrorMessage(error: unknown): Promise<string> {
    let message = (error as { message?: string })?.message || 'Erro ao buscar métricas da Meta';
    const ctx = (error as { context?: { json?: () => Promise<{ error?: string }> } })?.context;
    if (ctx && typeof ctx.json === 'function') {
        try {
            const body = await ctx.json();
            if (body?.error) message = body.error;
        } catch { /* corpo sem JSON */ }
    }
    return message;
}

/**
 * Métricas Meta de uma loja, conta por conta. O token de cada conta é resolvido
 * no servidor (edge meta-client-insights); aqui só convertemos para BRL e somamos.
 */
export async function fetchStoreMetaInsights(params: {
    clientId: string;
    since?: string;
    until?: string;
    datePreset?: string;
    daily?: boolean;
}): Promise<StoreMetaInsights> {
    const body: Record<string, unknown> = { action: 'insights', client_id: params.clientId, daily: params.daily ?? true };
    if (params.since && params.until) {
        body.since = params.since.split(' ')[0];
        body.until = params.until.split(' ')[0];
    } else {
        body.date_preset = params.datePreset || 'last_7d';
    }

    const { data, error } = await supabase.functions.invoke('meta-client-insights', { body });
    if (error) throw new Error(await invokeErrorMessage(error));

    const raw: EdgeAccount[] = data?.accounts ?? [];
    const rates = await getFxRates(raw.map((a) => a.currency));

    const sum = { spend: 0, impressions: 0, clicks: 0, reach: 0, conversions: 0, value: 0, atc: 0, ic: 0, lpv: 0 };
    const dailyMap: Record<string, DailyBreakdown> = {};
    let dominantCurrency = 'BRL';
    let dominantFx = 1;

    const accounts: AccountBreakdown[] = raw.map((a) => {
        const currency = (a.currency || 'BRL').toUpperCase();
        const fx = rates[currency] ?? 1;
        const t = a.totals;
        const spend = t.spend * fx;
        const conversionValue = t.conversionValue * fx;

        sum.spend += spend;
        sum.value += conversionValue;
        sum.impressions += t.impressions;
        sum.clicks += t.clicks;
        sum.reach += t.reach;
        sum.conversions += t.conversions;
        sum.atc += t.addToCart;
        sum.ic += t.initiateCheckout;
        sum.lpv += t.landingPageViews;

        if (dominantCurrency === 'BRL' && currency !== 'BRL' && (t.spend > 0 || t.conversionValue > 0)) {
            dominantCurrency = currency;
            dominantFx = fx;
        }

        for (const d of a.daily ?? []) {
            const day = (dailyMap[d.date] ??= { date: d.date, spend: 0, revenue: 0, conversions: 0 });
            day.spend += d.spend * fx;
            day.revenue += d.revenue * fx;
            day.conversions += d.conversions;
        }

        return {
            accountId: a.account_id,
            name: a.name,
            businessName: a.business_name,
            currency,
            status: a.status,
            error: a.error,
            truncated: a.truncated,
            spend,
            conversionValue,
            conversions: t.conversions,
            impressions: t.impressions,
            clicks: t.clicks,
            roas: spend > 0 ? conversionValue / spend : 0,
        };
    });

    const totals: ClientMetrics = {
        totalSpend: sum.spend,
        totalConversions: sum.conversions,
        totalConversionValue: sum.value,
        totalImpressions: sum.impressions,
        totalClicks: sum.clicks,
        totalReach: sum.reach,
        totalAddToCart: sum.atc,
        totalInitiateCheckout: sum.ic,
        totalPageViews: sum.lpv,
        roas: sum.spend > 0 ? sum.value / sum.spend : 0,
        cpc: sum.clicks > 0 ? sum.spend / sum.clicks : 0,
        ctr: sum.impressions > 0 ? (sum.clicks / sum.impressions) * 100 : 0,
        cpa: sum.conversions > 0 ? sum.spend / sum.conversions : 0,
    };

    return {
        accounts,
        totals,
        daily: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
        warning: data?.warning ?? null,
        dominantCurrency,
        dominantFx,
    };
}

export function useClientMetrics({ clientId, datePreset = 'last_7d', startDate, endDate }: UseClientMetricsOptions) {
    const { clientData: contextClientData } = useDashboard();
    const [metrics, setMetrics] = useState<ClientMetrics>(INITIAL_METRICS);
    const [dailyBreakdown, setDailyBreakdown] = useState<DailyBreakdown[]>([]);
    const [accounts, setAccounts] = useState<AccountBreakdown[]>([]);
    const [warning, setWarning] = useState<string | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [lastFetched, setLastFetched] = useState<Date | null>(null);
    // Descarta resposta antiga quando a loja/período muda no meio da busca.
    const requestSeq = useRef(0);

    // Troca de contas vinculadas na loja precisa refazer a busca.
    const linkedAccountsKey = contextClientData && contextClientData.id === clientId
        ? (contextClientData.selected_ad_accounts || []).join(',')
        : '';

    const fetchMetrics = useCallback(async () => {
        const seq = ++requestSeq.current;
        if (!clientId) {
            setMetrics(INITIAL_METRICS);
            setDailyBreakdown([]);
            setAccounts([]);
            setWarning(null);
            return;
        }

        setIsLoading(true);
        setError(null);
        try {
            const result = await fetchStoreMetaInsights({ clientId, since: startDate, until: endDate, datePreset });
            if (seq !== requestSeq.current) return;

            setMetrics(result.totals);
            setDailyBreakdown(result.daily);
            setAccounts(result.accounts);
            setWarning(result.warning);
            setLastFetched(new Date());

            const failed = result.accounts.filter((a) => a.status !== 'ok');
            if (result.accounts.length > 0 && failed.length === result.accounts.length) {
                setError(failed[0].error || 'Nenhuma conta da loja pôde ser lida.');
            }
        } catch (err) {
            if (seq !== requestSeq.current) return;
            console.error('[useClientMetrics] Erro:', err);
            setError(err instanceof Error ? err.message : 'Erro ao buscar métricas');
            setMetrics(INITIAL_METRICS);
            setDailyBreakdown([]);
            setAccounts([]);
            setWarning(null);
        } finally {
            if (seq === requestSeq.current) setIsLoading(false);
        }
    }, [clientId, datePreset, startDate, endDate, linkedAccountsKey]);

    useEffect(() => {
        fetchMetrics();
    }, [fetchMetrics]);

    return {
        metrics,
        dailyBreakdown,
        accounts,
        warning,
        isLoading,
        error,
        lastFetched,
        refetch: fetchMetrics
    };
}
