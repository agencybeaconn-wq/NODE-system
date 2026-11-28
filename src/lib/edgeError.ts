/**
 * Mensagem real de uma edge function chamada por supabase.functions.invoke.
 * Em status não-2xx o supabase-js devolve só "Edge Function returned a non-2xx
 * status code"; o corpo ({ error }) fica em error.context (Response). As edges
 * Meta respondem em PT-BR (ex.: 409 "conta sem perfil conectado, reconecte").
 */
export async function getEdgeErrorMessage(error: unknown, fallback: string): Promise<string> {
    const ctx = (error as { context?: Response } | null)?.context;
    if (ctx && typeof ctx.json === "function") {
        try {
            const body = await ctx.clone().json();
            if (body?.error) return String(body.error);
        } catch {
            // corpo não é JSON: cai no fallback
        }
    }
    return fallback;
}
