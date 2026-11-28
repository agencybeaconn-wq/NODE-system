/**
 * Contas de anúncio da Meta vinculadas à loja (multi-BM).
 *
 * As contas vêm de ad_accounts do workspace, descobertas pelos perfis do Facebook
 * conectados em /connections. A loja pode usar contas de BMs e perfis diferentes.
 * Toda leitura e gravação passa pela edge meta-client-accounts: o navegador nunca
 * vê token nem chama a Graph API.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, ExternalLink, Loader2, RefreshCw, RotateCcw, Search } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useDashboard } from "@/contexts/DashboardContext";
import { getEdgeErrorMessage } from "@/lib/edgeError";

type ProfileState = "connected" | "disconnected" | "expired";

interface MetaAccount {
    account_id: string;
    name: string | null;
    currency: string | null;
    account_status: number | null;
    business_id: string | null;
    business_name: string | null;
    selected: boolean;
    usable: boolean;
    profile: { id: string; name: string | null; state: ProfileState } | null;
}

interface ListResponse {
    selected_account_ids: string[];
    missing_account_ids: string[];
    profiles_count: number;
    accounts: MetaAccount[];
}

interface SaveResponse {
    selected_account_ids: string[];
    kept_without_profile: string[];
}

interface SyncResponse {
    stores?: { client_id: string; status: "written" | "not_written"; reason: string | null }[];
}

// Códigos de account_status da Meta (Marketing API).
const ACCOUNT_STATUS: Record<number, string> = {
    1: "Ativa",
    2: "Desativada",
    3: "Pagamento pendente",
    7: "Em análise",
    8: "Liquidação pendente",
    9: "Período de carência",
    100: "Encerramento pendente",
    101: "Encerrada",
};

const SEM_BM = "Sem BM";

function sameSet(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    const s = new Set(a);
    return b.every((id) => s.has(id));
}

function profileWarning(acc: MetaAccount): string | null {
    if (acc.usable) return null;
    if (!acc.profile) return "Sem perfil do Facebook";
    if (acc.profile.state === "expired") return `Acesso de ${acc.profile.name || "perfil"} expirou`;
    return acc.profile.name ? `Perfil ${acc.profile.name} desconectado` : "Perfil desconectado";
}

interface ClientMetaAccountsProps {
    clientId: string;
}

export function ClientMetaAccounts({ clientId }: ClientMetaAccountsProps) {
    const { toast } = useToast();
    const navigate = useNavigate();
    const { workspaceId, refreshClients } = useDashboard();

    const [data, setData] = useState<ListResponse | null>(null);
    const [selected, setSelected] = useState<string[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState(false);
    const [search, setSearch] = useState("");
    // Descarta resposta atrasada de uma loja anterior (troca rápida de loja).
    const requestSeq = useRef(0);

    const load = useCallback(async () => {
        const seq = ++requestSeq.current;
        setIsLoading(true);
        setLoadError(null);
        const { data: res, error } = await supabase.functions.invoke<ListResponse>("meta-client-accounts", {
            body: { action: "list", client_id: clientId, workspace_id: workspaceId },
        });
        if (seq !== requestSeq.current) return;
        if (error || !res) {
            setLoadError(await getEdgeErrorMessage(error, "Não foi possível carregar as contas de anúncio."));
            setIsLoading(false);
            return;
        }
        setData(res);
        setSelected(res.selected_account_ids);
        setIsLoading(false);
    }, [clientId, workspaceId]);

    useEffect(() => {
        // Troca de loja ou de workspace: descarta o que era da loja anterior.
        setData(null);
        setSelected([]);
        setSearch("");
        load();
    }, [load]);

    const saved = useMemo(() => data?.selected_account_ids ?? [], [data]);
    const isDirty = !sameSet(selected, saved);
    const selectedSet = useMemo(() => new Set(selected), [selected]);
    const savedSet = useMemo(() => new Set(saved), [saved]);

    // Agrupa por BM; a busca filtra por nome, BM ou id.
    const groups = useMemo(() => {
        const q = search.trim().toLowerCase();
        const map = new Map<string, MetaAccount[]>();
        for (const acc of data?.accounts ?? []) {
            const bm = acc.business_name || SEM_BM;
            if (q && !`${acc.name ?? ""} ${bm} ${acc.account_id}`.toLowerCase().includes(q)) continue;
            const list = map.get(bm) ?? [];
            list.push(acc);
            map.set(bm, list);
        }
        return [...map.entries()]
            .map(([bm, accounts]) => ({
                bm,
                accounts: accounts.sort((a, b) => (a.name ?? a.account_id).localeCompare(b.name ?? b.account_id, "pt-BR")),
            }))
            .sort((a, b) => (a.bm === SEM_BM ? 1 : b.bm === SEM_BM ? -1 : a.bm.localeCompare(b.bm, "pt-BR")));
    }, [data, search]);

    const toggle = (accountId: string, checked: boolean) => {
        setSelected((prev) => (checked ? [...prev, accountId] : prev.filter((id) => id !== accountId)));
    };

    const handleSave = async () => {
        setIsSaving(true);
        const { data: res, error } = await supabase.functions.invoke<SaveResponse>("meta-client-accounts", {
            body: { action: "save", client_id: clientId, account_ids: selected, workspace_id: workspaceId },
        });
        if (error || !res) {
            toast({
                title: "Erro ao salvar contas",
                description: await getEdgeErrorMessage(error, "Não foi possível salvar as contas da loja."),
                variant: "destructive",
            });
            setIsSaving(false);
            return;
        }

        toast({
            title: "Contas da loja salvas",
            description: res.kept_without_profile.length > 0
                ? `${res.selected_account_ids.length} conta(s) vinculada(s). ${res.kept_without_profile.length} sem perfil conectado ficam fora da sincronização até o perfil ser reconectado.`
                : `${res.selected_account_ids.length} conta(s) vinculada(s) à loja.`,
        });
        setIsSaving(false);
        // Contexto: Smart Data, Analytics e o painel leem selected_ad_accounts dele.
        await Promise.all([load(), refreshClients()]);

        // Atualiza as métricas da loja em segundo plano, somando todas as contas.
        if (res.selected_account_ids.length > 0) {
            const { data: sync, error: syncError } = await supabase.functions.invoke<SyncResponse>("sync-meta-campaigns", {
                body: { client_id: clientId, days: 30, ...(workspaceId ? { workspace_id: workspaceId } : {}) },
            });
            if (syncError) {
                toast({
                    title: "Métricas não atualizadas",
                    description: await getEdgeErrorMessage(syncError, "As contas foram salvas, mas a sincronização falhou. Tente de novo mais tarde."),
                });
                return;
            }
            // A loja só é regravada com TODAS as contas lidas; senão o servidor mantém os números anteriores.
            const loja = sync?.stores?.find((s) => s.client_id === clientId);
            if (loja && loja.status !== "written") {
                toast({
                    title: "Métricas da loja não atualizadas",
                    description: loja.reason ?? "Alguma conta da loja não pôde ser lida. Os números anteriores foram mantidos.",
                });
            }
        }
    };

    const missing = data?.missing_account_ids ?? [];
    const hasAccounts = (data?.accounts.length ?? 0) > 0;

    return (
        <Card className="border-border/40">
            <CardHeader className="pb-4">
                <div className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-4 min-w-0">
                        <div className="w-12 h-12 shrink-0 rounded-2xl bg-blue-500/10 flex items-center justify-center border border-blue-500/20">
                            <svg className="w-6 h-6" viewBox="0 0 24 24" fill="#1877F2" aria-hidden="true">
                                <path d="M12 2C6.477 2 2 6.477 2 12c0 4.991 3.657 9.128 8.438 9.879V14.89h-2.54V12h2.54V9.797c0-2.506 1.492-3.89 3.777-3.89 1.094 0 2.238.195 2.238.195v2.46h-1.26c-1.243 0-1.63.771-1.63 1.562V12h2.773l-.443 2.89h-2.33v6.989C18.343 21.129 22 16.99 22 12c0-5.523-4.477-10-10-10z" />
                            </svg>
                        </div>
                        <div className="space-y-0.5 min-w-0">
                            <CardTitle className="text-lg font-bold tracking-tight">Meta Ads</CardTitle>
                            <CardDescription className="text-xs font-medium uppercase tracking-widest opacity-70">
                                Contas de anúncio da loja
                            </CardDescription>
                        </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        {data && (
                            <Badge variant="secondary" className="text-[10px] font-bold uppercase tracking-wider tabular-nums">
                                {saved.length} vinculada{saved.length === 1 ? "" : "s"}
                            </Badge>
                        )}
                        <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground hover:text-foreground active:scale-95 transition-transform"
                            onClick={load}
                            disabled={isLoading || isSaving}
                            aria-label="Recarregar contas"
                        >
                            <RefreshCw className={cn("w-3.5 h-3.5", isLoading && "animate-spin")} />
                        </Button>
                    </div>
                </div>
            </CardHeader>

            <CardContent className="space-y-4">
                {isLoading && !data ? (
                    <div className="space-y-2">
                        <Skeleton className="h-9 w-full rounded-lg" />
                        <Skeleton className="h-14 w-full rounded-xl" />
                        <Skeleton className="h-14 w-full rounded-xl" />
                    </div>
                ) : loadError ? (
                    <div className="flex flex-col items-center gap-3 py-8 text-center rounded-2xl border border-red-500/15 bg-red-500/5 px-4">
                        <AlertTriangle className="w-6 h-6 text-red-500/70" />
                        <p className="text-sm font-medium text-red-600 max-w-md">{loadError}</p>
                        <Button variant="outline" size="sm" className="rounded-full active:scale-95 transition-transform" onClick={load}>
                            <RefreshCw className="w-3.5 h-3.5 mr-2" />
                            Tentar de novo
                        </Button>
                    </div>
                ) : !hasAccounts && missing.length === 0 ? (
                    <div className="flex flex-col items-center gap-3 py-8 text-center rounded-2xl border border-dashed border-border/60 bg-muted/30 px-4">
                        <p className="text-sm font-semibold">
                            {data?.profiles_count ? "Nenhuma conta de anúncio registrada" : "Nenhum perfil do Facebook conectado"}
                        </p>
                        <p className="text-xs text-muted-foreground max-w-sm">
                            As contas aparecem aqui depois que um perfil do Facebook com acesso a elas é conectado ou atualizado na Central de Conexões.
                        </p>
                        <Button
                            variant="outline"
                            size="sm"
                            className="rounded-full hover:bg-background active:scale-95 transition-transform"
                            onClick={() => navigate("/connections")}
                        >
                            Ir para Conexões
                            <ExternalLink className="w-3.5 h-3.5 ml-2" />
                        </Button>
                    </div>
                ) : (
                    <>
                        <div className="relative">
                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
                            <Input
                                type="text"
                                placeholder="Buscar por nome, BM ou act_..."
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                className="pl-9 h-9 text-sm bg-background border-border/50 rounded-lg"
                            />
                        </div>

                        <div className="space-y-5 max-h-[420px] overflow-y-auto pr-1">
                            {groups.length === 0 && hasAccounts && (
                                <p className="py-6 text-center text-xs text-muted-foreground">
                                    Nenhuma conta encontrada para "{search}".
                                </p>
                            )}

                            {groups.map(({ bm, accounts }) => {
                                const marcadas = accounts.filter((a) => selectedSet.has(a.account_id)).length;
                                return (
                                    <section key={bm} className="space-y-2">
                                        <div className="flex items-center justify-between px-1">
                                            <h4 className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground truncate">{bm}</h4>
                                            <span className="text-[11px] text-muted-foreground tabular-nums">
                                                {marcadas}/{accounts.length}
                                            </span>
                                        </div>
                                        {accounts.map((acc) => {
                                            const isChecked = selectedSet.has(acc.account_id);
                                            // Conta sem perfil só pode ser desmarcada, nunca adicionada.
                                            const isLocked = !acc.usable && !isChecked;
                                            const warning = profileWarning(acc);
                                            const status = acc.account_status != null ? ACCOUNT_STATUS[acc.account_status] : null;
                                            const inputId = `meta-acc-${acc.account_id}`;
                                            return (
                                                <label
                                                    key={acc.account_id}
                                                    htmlFor={inputId}
                                                    className={cn(
                                                        "flex items-center gap-3 p-3 rounded-xl border transition-colors",
                                                        isLocked
                                                            ? "cursor-not-allowed opacity-60 border-border/40"
                                                            : "cursor-pointer hover:bg-muted/40 active:bg-muted/60",
                                                        isChecked ? "border-primary/40 bg-primary/[0.04]" : "border-border/50",
                                                    )}
                                                >
                                                    <Checkbox
                                                        id={inputId}
                                                        checked={isChecked}
                                                        disabled={isLocked || isSaving}
                                                        onCheckedChange={(v) => toggle(acc.account_id, v === true)}
                                                    />
                                                    <div className="flex-1 min-w-0">
                                                        <div className="flex items-center gap-2">
                                                            <span className="text-sm font-semibold truncate">{acc.name || acc.account_id}</span>
                                                            {savedSet.has(acc.account_id) && (
                                                                <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-emerald-500" title="Salva na loja" />
                                                            )}
                                                        </div>
                                                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                                                            <span className="tabular-nums">{acc.account_id}</span>
                                                            {acc.currency && <span className="uppercase">· {acc.currency}</span>}
                                                            {acc.profile?.name && acc.usable && <span className="truncate">· {acc.profile.name}</span>}
                                                        </div>
                                                        {warning && (
                                                            <div className="mt-1 flex items-center gap-1 text-[11px] font-medium text-amber-600">
                                                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                                                {warning}
                                                            </div>
                                                        )}
                                                    </div>
                                                    {status && (
                                                        <Badge
                                                            variant="outline"
                                                            className={cn(
                                                                "shrink-0 text-[10px] font-semibold",
                                                                acc.account_status === 1
                                                                    ? "border-emerald-500/30 text-emerald-600"
                                                                    : "border-border text-muted-foreground",
                                                            )}
                                                        >
                                                            {status}
                                                        </Badge>
                                                    )}
                                                </label>
                                            );
                                        })}
                                    </section>
                                );
                            })}

                            {missing.length > 0 && (
                                <section className="space-y-2">
                                    <h4 className="px-1 text-[11px] font-bold uppercase tracking-widest text-amber-600">
                                        Não registradas no workspace
                                    </h4>
                                    {missing.map((id) => {
                                        const inputId = `meta-missing-${id}`;
                                        return (
                                            <label
                                                key={id}
                                                htmlFor={inputId}
                                                className="flex items-center gap-3 p-3 rounded-xl border border-amber-500/30 bg-amber-500/5 cursor-pointer transition-colors hover:bg-amber-500/10 active:bg-amber-500/15"
                                            >
                                                <Checkbox
                                                    id={inputId}
                                                    checked={selectedSet.has(id)}
                                                    disabled={isSaving || !selectedSet.has(id)}
                                                    onCheckedChange={(v) => toggle(id, v === true)}
                                                />
                                                <div className="flex-1 min-w-0">
                                                    <span className="text-sm font-semibold tabular-nums">{id}</span>
                                                    <p className="text-[11px] text-amber-700">
                                                        Nenhum perfil conectado enxerga esta conta. Desmarque para salvar ou conecte o perfil certo.
                                                    </p>
                                                </div>
                                            </label>
                                        );
                                    })}
                                </section>
                            )}
                        </div>

                        {selected.length > 1 && (
                            <p className="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
                                <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />
                                Contas com o mesmo pixel podem contar a mesma compra; a receita real é a da loja.
                            </p>
                        )}

                        <div className="flex items-center gap-2 pt-3 border-t border-border/50">
                            <Button
                                onClick={handleSave}
                                disabled={!isDirty || isSaving}
                                className="flex-1 rounded-xl font-semibold active:scale-[0.98] transition-transform"
                            >
                                {isSaving && <Loader2 className="w-4 h-4 animate-spin mr-2" />}
                                {isDirty ? `Salvar ${selected.length} conta${selected.length === 1 ? "" : "s"}` : "Seleção salva"}
                            </Button>
                            {isDirty && (
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-10 w-10 text-muted-foreground hover:text-foreground active:scale-95 transition-transform"
                                    onClick={() => setSelected(saved)}
                                    disabled={isSaving}
                                    aria-label="Desfazer alterações"
                                    title="Desfazer alterações"
                                >
                                    <RotateCcw className="w-4 h-4" />
                                </Button>
                            )}
                        </div>

                        <button
                            type="button"
                            onClick={() => navigate("/connections")}
                            className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline active:opacity-70 transition-opacity"
                        >
                            Falta alguma conta? Conecte ou atualize o perfil do Facebook em Conexões
                        </button>
                    </>
                )}
            </CardContent>
        </Card>
    );
}
