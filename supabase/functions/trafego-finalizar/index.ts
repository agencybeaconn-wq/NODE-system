// Aba Tráfego do Comercial: registra o resultado final de um lead do formulário da Meta.
// "fechou" grava o valor do contrato e manda uma compra (Purchase) pra Meta pela Conversions API,
// com o lead_id da Meta: é assim que o algoritmo aprende quem vira cliente, não só quem preenche.
// "perdido" só grava o motivo. Uma venda nunca é mandada duas vezes pro mesmo lead.
//
// Quem chama: usuário logado da equipe do CRM (o acesso ao cartão é conferido pela RLS de crm_leads).
// Env: NODE_META_CAPI_TOKEN (já usado pela receive-external-lead), NODE_META_PIXEL_ID (opcional).
import { instrument } from "../_shared/logger.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { z } from "https://esm.sh/zod@3.25.76";

const PIXEL_ID = Deno.env.get("NODE_META_PIXEL_ID") || "1600687831245451";
const CAPI_TOKEN = Deno.env.get("NODE_META_CAPI_TOKEN") || "";

const Pedido = z.discriminatedUnion("resultado", [
    z.object({ resultado: z.literal("fechou"), crm_lead_id: z.string().uuid(), valor: z.number().positive().max(1_000_000) }).strict(),
    z.object({ resultado: z.literal("perdido"), crm_lead_id: z.string().uuid(), motivo: z.string().trim().min(2).max(300) }).strict(),
]);

async function enviarCompra(metaLeadId: string, valor: number): Promise<string> {
    if (!CAPI_TOKEN) return "capi desligada (sem token)";
    const r = await fetch(`https://graph.facebook.com/v21.0/${PIXEL_ID}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            data: [{
                event_name: "Purchase",
                event_time: Math.floor(Date.now() / 1000),
                action_source: "system_generated",
                user_data: { lead_id: metaLeadId },
                custom_data: { value: valor, currency: "BRL", event_source: "crm", lead_event_source: "NODE CRM" },
            }],
            access_token: CAPI_TOKEN,
        }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`CAPI ${r.status}: ${JSON.stringify(j?.error?.message ?? j).slice(0, 200)}`);
    return `enviado (${j.events_received ?? "?"} evento)`;
}

// @ts-ignore: Deno global do runtime de Edge Functions
Deno.serve(instrument("trafego-finalizar", async (req: Request) => {
    const cabecalhos = { ...corsHeaders, "Content-Type": "application/json" };
    const responder = (status: number, corpo: Record<string, unknown>) => new Response(JSON.stringify(corpo), { status, headers: cabecalhos });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cabecalhos });
    if (req.method !== "POST") return responder(405, { erro: "metodo" });

    const auth = req.headers.get("authorization") || "";
    if (!auth.startsWith("Bearer ")) return responder(401, { erro: "login" });
    const url = Deno.env.get("SUPABASE_URL") || "";
    const usuario = createClient(url, Deno.env.get("SUPABASE_ANON_KEY") || "", { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: quem } = await usuario.auth.getUser();
    if (!quem?.user) return responder(401, { erro: "login" });

    let bruto: unknown;
    try { bruto = await req.json(); } catch { return responder(400, { erro: "json" }); }
    const lido = Pedido.safeParse(bruto);
    if (!lido.success) return responder(400, { erro: "dados" });
    const p = lido.data;

    // A RLS de crm_leads decide: quem não é da equipe do workspace não enxerga o cartão.
    const { data: lead } = await usuario.from("crm_leads").select("id, workspace_id").eq("id", p.crm_lead_id).maybeSingle();
    if (!lead) return responder(404, { erro: "lead" });

    const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "", { auth: { persistSession: false } });
    const { data: anterior } = await db.from("crm_traffic_outcomes").select("outcome").eq("crm_lead_id", lead.id).maybeSingle();
    if (anterior?.outcome === "fechou") return responder(409, { erro: "ja-fechado" });

    const registro = {
        crm_lead_id: lead.id, workspace_id: lead.workspace_id, outcome: p.resultado,
        value: p.resultado === "fechou" ? Math.round(p.valor * 100) / 100 : null,
        reason: p.resultado === "perdido" ? p.motivo.replace(/[\u0000-\u001f\u007f]/g, " ") : null,
        decided_by: quem.user.id, decided_at: new Date().toISOString(), meta_status: p.resultado === "fechou" ? "pendente" : null,
    };
    const { error } = await db.from("crm_traffic_outcomes").upsert(registro);
    if (error) { console.error("trafego-finalizar: gravar", error.code); return responder(500, { erro: "gravar" }); }

    if (p.resultado !== "fechou") return responder(200, { ok: true });

    // A venda já está gravada; a Meta é um aviso a mais. Se falhar, fica marcado pra ver no cartão.
    const { data: sync } = await db.from("meta_form_leads_sync").select("meta_lead_id").eq("crm_lead_id", lead.id).maybeSingle();
    let status: string;
    try {
        status = sync?.meta_lead_id ? await enviarCompra(sync.meta_lead_id, registro.value as number) : "sem lead da Meta";
    } catch (e) {
        status = `falhou: ${(e as Error).message}`.slice(0, 250);
        console.error("trafego-finalizar: capi", status);
    }
    await db.from("crm_traffic_outcomes").update({ meta_status: status }).eq("crm_lead_id", lead.id);
    return responder(200, { ok: true, meta: status });
}));
