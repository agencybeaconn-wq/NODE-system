// Puxa os leads do formulário instantâneo da Meta (campanha "NODE | Natal 35% | Formulário", 05/12/2026)
// e grava no CRM do workspace da agência, coluna Lead (1ª do kanban). Roda pelo pg_cron a cada 5 min.
// Busca periódica em vez de webhook: não depende de assinatura do app na página nem de revisão da Meta.
//
// Env obrigatórios:
//   META_LEADS_TOKEN         token do usuário do sistema node-mcp (BM NODE Agency) com leads_retrieval
//   META_LEADS_SYNC_SECRET   segredo do cron (mesmo valor no vault como meta_leads_sync_secret)
// Opcionais:
//   META_LEADS_FORMS         ids de formulário separados por vírgula (sobrepõe o fixo abaixo)
//   CRM_WORKSPACE_ID         sobrepõe o workspace fixo
import { instrument } from "../_shared/logger.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const V = "https://graph.facebook.com/v21.0";
const PAGINA = "1419576427903347"; // página NODE Agency (id público)
const FORMS = (Deno.env.get("META_LEADS_FORMS") || "1699084794961697").split(",").map((s) => s.trim()).filter(Boolean);
const WORKSPACE_ID = Deno.env.get("CRM_WORKSPACE_ID") || "3cb9ac39-d833-449e-a4ae-77197a5eba3b";
const TOKEN = Deno.env.get("META_LEADS_TOKEN") || "";
const SEGREDO = Deno.env.get("META_LEADS_SYNC_SECRET") || "";

// Rótulos das respostas: o CRM mostra texto que a NODE controla.
const PRECISA: Record<string, string> = { pagina: "Página de venda", site: "Site", loja: "Loja virtual completa", motion: "Vídeo motion" };
const VENDE: Record<string, string> = { sim: "Sim", nao: "Ainda não" };
const QUANDO: Record<string, string> = { semana: "Esta semana", natal: "Até o Natal", pesquisando: "Só pesquisando" };

const limpar = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const digitos = (s: string) => s.replace(/\D/g, "");

function iguais(a: string, b: string): boolean {
    const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
    if (x.length !== y.length) return false;
    let d = 0;
    for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
    return d === 0;
}

async function graph(caminho: string, token: string, params: Record<string, string> = {}) {
    const url = new URL(`${V}/${caminho}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Meta ${r.status}: ${JSON.stringify(j?.error?.message ?? j).slice(0, 200)}`);
    return j;
}

type LeadMeta = { id: string; created_time: string; campaign_name?: string; ad_name?: string; field_data?: { name: string; values: string[] }[] };

// @ts-ignore: Deno global do runtime de Edge Functions
Deno.serve(instrument("sync-meta-form-leads", async (req: Request) => {
    const responder = (status: number, corpo: Record<string, unknown>) =>
        new Response(JSON.stringify(corpo), { status, headers: { "Content-Type": "application/json" } });
    if (req.method !== "POST") return responder(405, { erro: "metodo" });
    if (!SEGREDO || !TOKEN) return responder(500, { erro: "configuracao" });
    if (!iguais(req.headers.get("x-sync-secret") || "", SEGREDO)) return responder(401, { erro: "segredo" });

    const db = createClient(Deno.env.get("SUPABASE_URL") || "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "", { auth: { persistSession: false } });
    const { access_token: tokenPagina } = await graph(PAGINA, TOKEN, { fields: "access_token" });

    const { data: colunas } = await db.from("crm_kanban_columns").select("id, title")
        .eq("workspace_id", WORKSPACE_ID).order("order_index", { ascending: true }).limit(1);
    const coluna = colunas?.[0];
    const statusColuna = coluna?.title ? coluna.title.trim().toLowerCase().replace(/\s+/g, "_") : "contato";

    let novos = 0, repetidos = 0, falhas = 0;
    for (const form of FORMS) {
        const { data: leads } = await graph(`${form}/leads`, tokenPagina, { fields: "id,created_time,campaign_name,ad_name,field_data", limit: "100" }) as { data: LeadMeta[] };
        if (!leads?.length) continue;
        const { data: vistos } = await db.from("meta_form_leads_sync").select("meta_lead_id").in("meta_lead_id", leads.map((l) => l.id));
        const jaVistos = new Set((vistos || []).map((v) => v.meta_lead_id));

        for (const l of leads.filter((x) => !jaVistos.has(x.id))) {
            const campo = (n: string) => l.field_data?.find((f) => f.name === n)?.values?.[0] ?? "";
            const nome = limpar(campo("full_name"), 80) || "Sem nome";
            let fone = digitos(campo("phone_number"));
            fone = fone.replace(/^55(?=\d{10,11}$)/, "");
            if (fone.length < 10) { falhas++; console.error("sync-meta-form-leads: telefone inválido no lead", l.id); continue; }

            // Reserva o id antes de gravar: duas execuções simultâneas não criam cartão duplicado.
            const { error: erroReserva } = await db.from("meta_form_leads_sync").insert({ meta_lead_id: l.id, form_id: form });
            if (erroReserva) { if (erroReserva.code !== "23505") { falhas++; console.error("sync-meta-form-leads: reserva", erroReserva.code); } continue; }

            const precisa = PRECISA[campo("precisa")] ?? limpar(campo("precisa"), 60);
            const quando = QUANDO[campo("quando")] ?? limpar(campo("quando"), 60);
            const vende = VENDE[campo("vende")] ?? limpar(campo("vende"), 60);
            const observacoes = [
                `Veio do formulário da Meta (Natal 35%) em ${new Date(l.created_time).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}.`,
                `Quer: ${precisa}`, `Já vende online: ${vende}`, `Quando quer começar: ${quando}`,
                l.ad_name ? `Anúncio: ${limpar(l.ad_name, 120)}` : "",
            ].filter(Boolean).join("\n");

            const { data: candidatos } = await db.from("crm_leads").select("id, phone, observations")
                .eq("workspace_id", WORKSPACE_ID).is("archived_at", null).like("phone", `%${fone.slice(-4)}%`)
                .order("created_at", { ascending: false }).limit(20);
            const existente = (candidatos || []).find((c) => digitos(c.phone || "").endsWith(fone));

            const { data: gravado, error } = existente
                ? await db.from("crm_leads").update({
                    observations: `${existente.observations || ""}\n\nNovo envio pelo formulário da Meta:\n${observacoes}`.trim().slice(0, 8000),
                    next_contact_at: new Date().toISOString(),
                }).eq("id", existente.id).select("id").single()
                : await db.from("crm_leads").insert({
                    workspace_id: WORKSPACE_ID, name: nome, phone: fone, lead_status: statusColuna, column_id: coluna?.id ?? null,
                    product_interest: precisa, observations: observacoes, utm_source: "meta-formulario", utm_medium: "paid",
                    utm_campaign: l.campaign_name ? limpar(l.campaign_name, 200) : null, utm_content: l.ad_name ? limpar(l.ad_name, 200) : null,
                }).select("id").single();
            if (error) {
                falhas++;
                console.error("sync-meta-form-leads: gravar", error.code);
                // Solta a reserva pra tentar de novo no próximo ciclo.
                await db.from("meta_form_leads_sync").delete().eq("meta_lead_id", l.id);
                continue;
            }
            // Liga o lead da Meta ao cartão: a aba Tráfego usa isso pra mandar a venda de volta (CAPI).
            const { error: erroLiga } = await db.from("meta_form_leads_sync").update({ crm_lead_id: gravado?.id ?? null }).eq("meta_lead_id", l.id);
            if (erroLiga) console.error("sync-meta-form-leads: ligar cartão", erroLiga.code);
            existente ? repetidos++ : novos++;
        }
    }
    console.info(`sync-meta-form-leads: ${novos} novos, ${repetidos} atualizados, ${falhas} falhas`);
    return responder(200, { novos, atualizados: repetidos, falhas });
}));
