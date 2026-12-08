import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, X, MessageCircle, Pencil, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { linkWhatsApp } from "@/lib/whatsapp";
import { cn } from "@/lib/utils";
import type { CrmLead } from "@/pages/Comercial";

// Aba Tráfego (07/12/2026): leads do formulário da Meta e o fim do funil.
// "Fechou" manda a venda com valor pra Meta (edge trafego-finalizar); "Perdido" só registra o motivo.
// Quem grava é a edge function: a tabela crm_traffic_outcomes só tem leitura pra equipe (RLS).

type Resultado = { crm_lead_id: string; outcome: "fechou" | "perdido"; value: number | null; reason: string | null; decided_at: string; meta_status: string | null };
type Filtro = "pendentes" | "fechou" | "perdido";
const ORIGEM_FORMULARIO = "meta-formulario";

// A tabela é nova e ainda não está nos tipos gerados: a leitura é tipada aqui.
async function listarResultados(): Promise<Resultado[]> {
    const { data, error } = await (supabase.from as unknown as (t: string) => ReturnType<typeof supabase.from>)("crm_traffic_outcomes")
        .select("crm_lead_id, outcome, value, reason, decided_at, meta_status");
    if (error) throw error;
    return (data ?? []) as unknown as Resultado[];
}

// As respostas do formulário moram nas observações do cartão (gravadas pela sync-meta-form-leads).
function resposta(obs: string | null, rotulo: string): string | null {
    const linha = (obs ?? "").split("\n").find((l) => l.startsWith(`${rotulo}: `));
    return linha ? linha.slice(rotulo.length + 2) : null;
}

// Qualificação pelo prazo que o lead respondeu: quem quer começar já vem primeiro.
type Temperatura = "quente" | "morno" | "frio";
const TEMPERATURA: Record<string, Temperatura> = { "Esta semana": "quente", "Até o Natal": "morno" };
const ORDEM_TEMP: Record<Temperatura, number> = { quente: 0, morno: 1, frio: 2 };
const ROTULO_TEMP: Record<Temperatura, { texto: string; classe: string }> = {
    quente: { texto: "Quente", classe: "border-amber-500/40 bg-amber-500/15 text-amber-500" },
    morno: { texto: "Morno", classe: "border-sky-500/30 bg-sky-500/10 text-sky-400" },
    frio: { texto: "Frio", classe: "border-border bg-secondary/50 text-muted-foreground" },
};
const temperatura = (l: CrmLead): Temperatura => TEMPERATURA[resposta(l.observations, "Quando quer começar") ?? ""] ?? "frio";

const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const data = (iso: string) => new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

async function finalizar(corpo: Record<string, unknown>) {
    const { data: r, error } = await supabase.functions.invoke("trafego-finalizar", { body: corpo });
    if (error) {
        let codigo = "";
        const ctx = (error as { context?: Response }).context;
        if (ctx && typeof ctx.json === "function") { try { codigo = (await ctx.json())?.erro ?? ""; } catch { /* sem corpo */ } }
        throw new Error(codigo === "ja-fechado" ? "Esse lead já foi marcado como fechado." : codigo === "lead" ? "Você não tem acesso a esse lead." : "Não deu pra salvar. Tenta de novo.");
    }
    return r as { ok: boolean; meta?: string };
}

export function TrafegoLeads({ leads, onEditLead }: { leads: CrmLead[]; onEditLead: (l: CrmLead) => void }) {
    const qc = useQueryClient();
    const resultados = useQuery({ queryKey: ["crm_traffic_outcomes"], queryFn: listarResultados });
    const [filtro, setFiltro] = useState<Filtro>("pendentes");
    const [dialogo, setDialogo] = useState<{ lead: CrmLead; tipo: "fechou" | "perdido" } | null>(null);
    const [campo, setCampo] = useState("");
    const [salvando, setSalvando] = useState(false);

    const porLead = useMemo(() => new Map((resultados.data ?? []).map((r) => [r.crm_lead_id, r])), [resultados.data]);
    const doFormulario = useMemo(() => leads.filter((l) => l.utm_source === ORIGEM_FORMULARIO)
        .sort((a, b) => ORDEM_TEMP[temperatura(a)] - ORDEM_TEMP[temperatura(b)] || b.created_at.localeCompare(a.created_at)), [leads]);
    const contagem = useMemo(() => {
        const c = { pendentes: 0, fechou: 0, perdido: 0, receita: 0, quente: 0, morno: 0, frio: 0 };
        for (const l of doFormulario) {
            const r = porLead.get(l.id);
            if (!r) { c.pendentes++; c[temperatura(l)]++; } else { c[r.outcome]++; if (r.outcome === "fechou") c.receita += r.value ?? 0; }
        }
        return c;
    }, [doFormulario, porLead]);
    const visiveis = doFormulario.filter((l) => {
        const r = porLead.get(l.id);
        return filtro === "pendentes" ? !r : r?.outcome === filtro;
    });

    const abrir = (lead: CrmLead, tipo: "fechou" | "perdido") => { setCampo(""); setDialogo({ lead, tipo }); };
    const valorDigitado = Number(campo.replace(/\./g, "").replace(",", "."));
    const podeSalvar = dialogo?.tipo === "fechou" ? Number.isFinite(valorDigitado) && valorDigitado > 0 : campo.trim().length >= 2;

    async function salvar() {
        if (!dialogo || !podeSalvar) return;
        setSalvando(true);
        try {
            const r = await finalizar(dialogo.tipo === "fechou"
                ? { resultado: "fechou", crm_lead_id: dialogo.lead.id, valor: valorDigitado }
                : { resultado: "perdido", crm_lead_id: dialogo.lead.id, motivo: campo.trim() });
            if (dialogo.tipo === "fechou") {
                if (r.meta?.startsWith("enviado")) toast.success("Venda registrada e enviada pra Meta.");
                else toast.warning(`Venda registrada, mas a Meta não recebeu (${r.meta ?? "sem resposta"}).`);
            } else toast.success("Lead marcado como perdido.");
            setDialogo(null);
            await qc.invalidateQueries({ queryKey: ["crm_traffic_outcomes"] });
        } catch (e) {
            toast.error((e as Error).message);
        } finally {
            setSalvando(false);
        }
    }

    return (
        <div className="flex h-full min-h-0 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-xl border border-border bg-secondary/40 p-1" role="tablist" aria-label="Situação">
                    {([["pendentes", `Em aberto (${contagem.pendentes})`], ["fechou", `Fechados (${contagem.fechou})`], ["perdido", `Perdidos (${contagem.perdido})`]] as const).map(([v, rotulo]) => (
                        <button key={v} type="button" role="tab" aria-selected={filtro === v} onClick={() => setFiltro(v)}
                            className={cn("rounded-lg px-4 py-1.5 text-sm font-medium transition-colors active:scale-[0.98]",
                                filtro === v ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground")}>
                            {rotulo}
                        </button>
                    ))}
                </div>
                {filtro === "pendentes" && contagem.pendentes > 0 && (
                    <span className="flex items-center gap-1.5 text-xs">
                        {(["quente", "morno", "frio"] as const).map((t) => (
                            <span key={t} className={cn("rounded-full border px-2.5 py-1 font-medium tabular-nums", ROTULO_TEMP[t].classe)}>{contagem[t]} {ROTULO_TEMP[t].texto.toLowerCase()}{contagem[t] === 1 ? "" : "s"}</span>
                        ))}
                    </span>
                )}
                {contagem.fechou > 0 && <span className="text-sm text-muted-foreground">Faturado pelo tráfego: <strong className="text-foreground tabular-nums">{brl(contagem.receita)}</strong></span>}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto rounded-2xl border border-border/60 bg-card/40">
                {resultados.isLoading ? (
                    <div className="flex items-center justify-center p-10 text-sm text-muted-foreground"><Loader2 className="mr-2 h-4 w-4 animate-spin" />Carregando</div>
                ) : resultados.isError ? (
                    <div className="p-10 text-center text-sm text-destructive">Não deu pra carregar os resultados. Recarrega a página.</div>
                ) : visiveis.length === 0 ? (
                    <div className="p-10 text-center text-sm text-muted-foreground">
                        {filtro === "pendentes" ? "Nenhum lead do formulário em aberto." : "Nada aqui ainda."}
                    </div>
                ) : (
                    <ul className="divide-y divide-border/60">
                        {visiveis.map((l) => {
                            const r = porLead.get(l.id);
                            const zap = linkWhatsApp(l.phone, { texto: `Oi ${l.name.split(" ")[0]}! Aqui é da NODE. Vi que você preencheu nosso formulário de Natal. Bora conversar?` });
                            const quando = resposta(l.observations, "Quando quer começar");
                            const temp = ROTULO_TEMP[temperatura(l)];
                            const vende = resposta(l.observations, "Já vende online");
                            return (
                                <li key={l.id} className="grid grid-cols-1 items-center gap-x-6 gap-y-2 px-4 py-3 transition-colors hover:bg-secondary/30 lg:grid-cols-[minmax(170px,1fr)_minmax(260px,1.4fr)_auto]">
                                    <div className="min-w-0">
                                        <div className="font-semibold tracking-tight">{l.name}</div>
                                        <div className="text-xs text-muted-foreground tabular-nums">{data(l.created_at)} · {l.phone}</div>
                                    </div>
                                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                                        {!r && <span className={cn("rounded-full border px-2.5 py-1 font-semibold", temp.classe)}>{temp.texto}</span>}
                                        <span className="rounded-full border border-border bg-secondary/40 px-2.5 py-1 font-medium text-foreground">{l.product_interest ?? "Não informado"}</span>
                                        <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">{quando ?? "Sem prazo"}</span>
                                        <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">{vende === "Sim" ? "Já vende online" : vende ? "Ainda não vende" : "Vende: ?"}</span>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 lg:justify-end">
                                        {r ? (
                                            <span className="text-sm">
                                                {r.outcome === "fechou"
                                                    ? <><strong className="tabular-nums">{brl(r.value ?? 0)}</strong>{r.meta_status && !r.meta_status.startsWith("enviado") && <span className="ml-2 text-xs text-destructive">Meta: {r.meta_status}</span>}</>
                                                    : <span className="text-muted-foreground">{r.reason}</span>}
                                            </span>
                                        ) : null}
                                        {zap && <Button asChild size="sm" variant="outline"><a href={zap} target="_blank" rel="noopener noreferrer"><MessageCircle className="mr-1.5 h-4 w-4" />WhatsApp</a></Button>}
                                        <Button size="sm" variant="ghost" onClick={() => onEditLead(l)} aria-label="Abrir cartão"><Pencil className="h-4 w-4" /></Button>
                                        {r?.outcome !== "fechou" && (
                                            <>
                                                <Button size="sm" className="bg-emerald-600 text-white hover:bg-emerald-500" onClick={() => abrir(l, "fechou")}><Check className="mr-1.5 h-4 w-4" />Fechou</Button>
                                                {!r && <Button size="sm" variant="outline" className="hover:border-destructive/50 hover:text-destructive" onClick={() => abrir(l, "perdido")}><X className="mr-1.5 h-4 w-4" />Perdido</Button>}
                                            </>
                                        )}
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>

            <Dialog open={!!dialogo} onOpenChange={(o) => !o && !salvando && setDialogo(null)}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>{dialogo?.tipo === "fechou" ? "Fechou com" : "Perdeu"} {dialogo?.lead.name}</DialogTitle>
                        <DialogDescription>
                            {dialogo?.tipo === "fechou"
                                ? "Coloca o valor do contrato. A venda vai pra Meta, que passa a buscar gente parecida com quem compra. Não dá pra desfazer."
                                : "Qual foi o motivo? Fica registrado só aqui, nada vai pra Meta."}
                        </DialogDescription>
                    </DialogHeader>
                    <Input autoFocus value={campo} onChange={(e) => setCampo(e.target.value)} onKeyDown={(e) => e.key === "Enter" && salvar()}
                        inputMode={dialogo?.tipo === "fechou" ? "decimal" : "text"} maxLength={dialogo?.tipo === "fechou" ? 15 : 300}
                        placeholder={dialogo?.tipo === "fechou" ? "Valor em R$, ex.: 1.297,00" : "Ex.: achou caro, sumiu, só pesquisando"} />
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setDialogo(null)} disabled={salvando}>Cancelar</Button>
                        <Button onClick={salvar} disabled={!podeSalvar || salvando}
                            className={dialogo?.tipo === "fechou" ? "bg-emerald-600 text-white hover:bg-emerald-500" : ""}>
                            {salvando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Salvar
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
