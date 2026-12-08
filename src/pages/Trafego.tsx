import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useDashboard } from "@/contexts/DashboardContext";
import { usePermissions } from "@/contexts/PermissionsContext";
import { TrafegoLeads } from "@/components/crm/TrafegoLeads";
import { LeadModal } from "@/components/crm/LeadModal";
import type { CrmLead } from "@/pages/Comercial";

// Página Tráfego (08/12/2026): saiu de dentro do Comercial a pedido do JV.
// Mostra só os leads que vieram do formulário da Meta; o cartão completo abre no mesmo LeadModal do CRM.

type Coluna = { id: string; title: string; color: string; order_index: number };

export default function Trafego() {
    const { workspaceId } = useDashboard();
    const { canView } = usePermissions();
    const [leads, setLeads] = useState<CrmLead[]>([]);
    const [colunas, setColunas] = useState<Coluna[]>([]);
    const [carregando, setCarregando] = useState(true);
    const [aberto, setAberto] = useState<CrmLead | null>(null);

    const carregar = useCallback(async () => {
        if (!workspaceId) return;
        const [l, c] = await Promise.all([
            supabase.from("crm_leads").select("*").eq("workspace_id", workspaceId).eq("utm_source", "meta-formulario")
                .is("archived_at", null).order("created_at", { ascending: false }),
            supabase.from("crm_kanban_columns" as never).select("*").eq("workspace_id", workspaceId).order("order_index", { ascending: true }),
        ]);
        if (l.error || c.error) toast.error("Não deu pra carregar os leads do tráfego.");
        setLeads((l.data as unknown as CrmLead[]) ?? []);
        setColunas((c.data as unknown as Coluna[]) ?? []);
        setCarregando(false);
    }, [workspaceId]);

    useEffect(() => { void carregar(); }, [carregar]);

    async function arquivar(id: string) {
        const { error } = await supabase.from("crm_leads").update({ archived_at: new Date().toISOString() } as never).eq("id", id);
        if (error) { toast.error("Não deu pra arquivar."); return; }
        toast.success("Lead arquivado");
        setAberto(null);
        void carregar();
    }

    if (!canView("crm")) return <div className="p-8 text-center text-muted-foreground">Acesso negado.</div>;

    return (
        <div className="flex h-full min-h-screen flex-col bg-background/30 p-10 backdrop-blur-sm">
            <div className="mb-6 shrink-0">
                <h1 className="text-3xl font-black tracking-tight text-foreground">Tráfego</h1>
                <p className="mt-1 max-w-2xl text-muted-foreground">Leads do formulário da Meta. Marque quem fechou: a venda volta pra Meta e o anúncio aprende quem compra.</p>
            </div>
            <div className="min-h-[560px] flex-1 lg:h-[calc(100vh-12rem)] lg:flex-none">
                {carregando
                    ? <div className="p-10 text-center text-sm text-muted-foreground">Carregando</div>
                    : <TrafegoLeads leads={leads} onEditLead={setAberto} />}
            </div>
            <LeadModal open={!!aberto} onOpenChange={(o) => !o && setAberto(null)} leadToEdit={aberto}
                columns={colunas as never} onSaved={() => { setAberto(null); void carregar(); }} onArchive={arquivar} />
        </div>
    );
}
