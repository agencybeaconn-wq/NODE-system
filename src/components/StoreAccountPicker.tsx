/**
 * Conta Meta ativa da loja selecionada (multi-BM).
 *
 * A loja pode ter contas de BMs diferentes; Assets, Chat da IA, Públicos, UTM e
 * Comentários trabalham com UMA conta por vez (selectedAccountId). Com uma conta
 * só, o contexto já escolhe sozinho e este seletor não aparece. No celular o
 * header não comporta o seletor: vale a primeira conta da loja.
 * Nomes vêm de ad_accounts (só leitura, sem token; cliente do portal não lê pela
 * RLS e vê o id da conta).
 */
import { useEffect, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { useDashboard } from "@/contexts/DashboardContext";

export function StoreAccountPicker() {
    const { selectedStoreAccounts, selectedAccountId, selectAccount, workspaceId } = useDashboard();
    const [names, setNames] = useState<Record<string, string>>({});
    const key = selectedStoreAccounts.join(",");

    useEffect(() => {
        if (selectedStoreAccounts.length < 2 || !workspaceId) return;
        let ativo = true;
        supabase
            .from("ad_accounts")
            .select("account_id, name")
            .eq("workspace_id", workspaceId)
            .in("account_id", selectedStoreAccounts)
            .then(({ data, error }) => {
                if (!ativo) return;
                if (error) {
                    console.warn("[StoreAccountPicker] Nomes das contas indisponíveis:", error.message);
                    return;
                }
                setNames(Object.fromEntries((data ?? []).map((r) => [r.account_id, r.name || r.account_id])));
            });
        return () => { ativo = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, workspaceId]);

    if (selectedStoreAccounts.length < 2) return null;

    return (
        <Select value={selectedAccountId ?? undefined} onValueChange={selectAccount}>
            <SelectTrigger
                className="hidden sm:flex h-10 w-[220px] shrink-0 hover:bg-accent hover:text-accent-foreground active:scale-[0.98] transition-transform"
                aria-label="Conta de anúncio ativa da loja"
            >
                <SelectValue placeholder="Conta de anúncio" />
            </SelectTrigger>
            <SelectContent>
                {selectedStoreAccounts.map((id) => (
                    <SelectItem key={id} value={id} className="cursor-pointer">
                        {names[id] ? `${names[id]} (${id.replace("act_", "")})` : id}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}
