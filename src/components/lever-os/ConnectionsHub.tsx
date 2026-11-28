import { useState, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Check, ExternalLink, Unlink, Loader2, Store, Zap, RefreshCw, AlertCircle } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useDashboard } from "@/contexts/DashboardContext";
import { LEVER_SHOPIFY_SCOPES_CSV } from "@/constants/shopifyScopes";

interface ShopifyConnection {
    shopify_domain: string | null;
    shopify_status: 'disconnected' | 'pending' | 'connected' | 'error';
    shopify_shop_name: string | null;
    shopify_connected_at: string | null;
}

interface CartPandaConnection {
    cartpanda_store_slug: string | null;
    cartpanda_status: 'disconnected' | 'pending' | 'connected' | 'error';
    cartpanda_store_name: string | null;
    cartpanda_connected_at: string | null;
}

interface ClarityConnection {
    clarity_project_id: string | null;
    clarity_status: 'disconnected' | 'pending' | 'connected' | 'error';
    clarity_connected_at: string | null;
    clarity_snippet_installed: boolean;
}

interface ConnectionsHubProps {
    onConnectionChange?: (type: 'shopify' | 'kartpanda', connected: boolean, data?: any) => void;
    /** Página do cliente: mostra só o card da Shopify (CartPanda/Clarity ocultos).
     *  As contas da Meta da loja ficam em ClientMetaAccounts, via edge meta-client-accounts. */
    onlyShopify?: boolean;
}

export function ConnectionsHub({ onConnectionChange, onlyShopify = false }: ConnectionsHubProps) {
    const { toast } = useToast();
    const { selectedClientId, clientData, refreshClients } = useDashboard();
    const [searchParams, setSearchParams] = useSearchParams();

    // Shopify State - Real Integration
    const [shopifyDomain, setShopifyDomain] = useState("");
    const [shopifyClientId, setShopifyClientId] = useState("");
    const [shopifyClientSecret, setShopifyClientSecret] = useState("");
    const [isShopifyLoading, setIsShopifyLoading] = useState(false);
    const [shopifyConnection, setShopifyConnection] = useState<ShopifyConnection | null>(null);

    // CartPanda State
    const [cartpandaStoreSlug, setCartpandaStoreSlug] = useState("");
    const [cartpandaBearerToken, setCartpandaBearerToken] = useState("");
    const [isCartPandaLoading, setIsCartPandaLoading] = useState(false);
    const [cartpandaConnection, setCartpandaConnection] = useState<CartPandaConnection | null>(null);

    // Clarity State
    const [clarityProjectId, setClarityProjectId] = useState("");
    const [clarityApiToken, setClarityApiToken] = useState("");
    const [isClarityLoading, setIsClarityLoading] = useState(false);
    const [clarityConnection, setClarityConnection] = useState<ClarityConnection | null>(null);

    // Sync local states with clientData from context
    useEffect(() => {
        if (clientData) {
            setShopifyConnection({
                shopify_domain: (clientData as any).shopify_domain || null,
                shopify_status: (clientData as any).shopify_status || 'disconnected',
                shopify_shop_name: (clientData as any).shopify_shop_name || null,
                shopify_connected_at: (clientData as any).shopify_connected_at || null
            });

            if ((clientData as any).shopify_domain) {
                setShopifyDomain((clientData as any).shopify_domain);
            }
            if ((clientData as any).shopify_client_id) {
                setShopifyClientId((clientData as any).shopify_client_id);
            }
            if ((clientData as any).shopify_client_secret) {
                setShopifyClientSecret((clientData as any).shopify_client_secret);
            }

            setCartpandaConnection({
                cartpanda_store_slug: (clientData as any).cartpanda_store_slug || null,
                cartpanda_status: (clientData as any).cartpanda_status || 'disconnected',
                cartpanda_store_name: (clientData as any).cartpanda_store_name || null,
                cartpanda_connected_at: (clientData as any).cartpanda_connected_at || null
            });

            if ((clientData as any).cartpanda_store_slug) {
                setCartpandaStoreSlug((clientData as any).cartpanda_store_slug);
            }

            setClarityConnection({
                clarity_project_id: (clientData as any).clarity_project_id || null,
                clarity_status: (clientData as any).clarity_status || 'disconnected',
                clarity_connected_at: (clientData as any).clarity_connected_at || null,
                clarity_snippet_installed: (clientData as any).clarity_snippet_installed || false,
            });

            if ((clientData as any).clarity_project_id) {
                setClarityProjectId((clientData as any).clarity_project_id);
            }
        }
    }, [clientData]);

    // Handle Shopify OAuth callback from URL params
    useEffect(() => {
        const shopifyStatus = searchParams.get('shopify');
        const shopifyShop = searchParams.get('shop');

        if (shopifyStatus === 'success' && shopifyShop) {
            toast({
                title: "Shopify conectado!",
                description: `Loja ${shopifyShop} vinculada com sucesso.`
            });
            const newParams = new URLSearchParams(searchParams);
            newParams.delete('shopify');
            newParams.delete('shop');
            setSearchParams(newParams, { replace: true });
            refreshClients();
        } else if (shopifyStatus === 'error') {
            const message = searchParams.get('message') || 'Erro desconhecido';
            toast({
                title: "Erro na conexao Shopify",
                description: message,
                variant: "destructive"
            });
            const newParams = new URLSearchParams(searchParams);
            newParams.delete('shopify');
            newParams.delete('message');
            setSearchParams(newParams, { replace: true });
        }
    }, [searchParams]);

    const handleCartPandaConnect = async () => {
        if (!cartpandaStoreSlug.trim() || !cartpandaBearerToken.trim()) {
            toast({
                title: "Campos obrigatórios",
                description: "Preencha o slug da loja e o Bearer Token",
                variant: "destructive"
            });
            return;
        }

        if (!selectedClientId) {
            toast({
                title: "Cliente não selecionado",
                description: "Selecione um cliente antes de conectar",
                variant: "destructive"
            });
            return;
        }

        setIsCartPandaLoading(true);

        try {
            // Use direct fetch to debug CORS issue
            const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
            const supabaseAnonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

            console.log('Calling cartpanda-validate with fetch...');
            console.log('URL:', `${supabaseUrl}/functions/v1/cartpanda-validate`);

            const response = await fetch(`${supabaseUrl}/functions/v1/cartpanda-validate`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${supabaseAnonKey}`,
                    'apikey': supabaseAnonKey,
                },
                body: JSON.stringify({
                    storeSlug: cartpandaStoreSlug.trim(),
                    bearerToken: cartpandaBearerToken.trim(),
                    clientId: selectedClientId
                })
            });

            console.log('Fetch response status:', response.status);

            const data = await response.json();
            console.log('Response data:', data);

            if (!response.ok || data.error) {
                throw new Error(data.error || 'Erro ao conectar CartPanda');
            }

            toast({
                title: "CartPanda conectado!",
                description: `Loja ${data.storeName || cartpandaStoreSlug} vinculada com sucesso.`
            });

            setCartpandaConnection({
                cartpanda_store_slug: data.storeSlug,
                cartpanda_status: 'connected',
                cartpanda_store_name: data.storeName,
                cartpanda_connected_at: new Date().toISOString()
            });

            setCartpandaBearerToken(""); // Clear token from UI for security
            onConnectionChange?.('kartpanda', true, { storeSlug: data.storeSlug });
            refreshClients();
        } catch (error: any) {
            console.error('Error connecting CartPanda:', error);
            toast({
                title: "Erro ao conectar",
                description: error.message || "Não foi possível conectar a CartPanda",
                variant: "destructive"
            });
        } finally {
            setIsCartPandaLoading(false);
        }
    };

    const handleCartPandaDisconnect = async () => {
        if (!selectedClientId) return;

        setIsCartPandaLoading(true);
        try {
            const { error } = await (supabase as any)
                .from('agency_clients')
                .update({
                    cartpanda_status: 'disconnected',
                    cartpanda_bearer_token: null,
                    cartpanda_connected_at: null
                })
                .eq('id', selectedClientId);

            if (error) throw error;

            setCartpandaConnection({
                cartpanda_store_slug: cartpandaConnection?.cartpanda_store_slug || null,
                cartpanda_status: 'disconnected',
                cartpanda_store_name: null,
                cartpanda_connected_at: null
            });

            toast({ title: "CartPanda desconectado" });
            onConnectionChange?.('kartpanda', false);
            refreshClients();
        } catch (error: any) {
            toast({
                title: "Erro ao desconectar",
                description: error.message,
                variant: "destructive"
            });
        } finally {
            setIsCartPandaLoading(false);
        }
    };

    const isCartPandaConnected = cartpandaConnection?.cartpanda_status === 'connected';
    const isCartPandaPending = cartpandaConnection?.cartpanda_status === 'pending';

    // ─────────────── Clarity Handlers ───────────────
    const handleClarityConnect = async () => {
        if (!clarityProjectId.trim() || !clarityApiToken.trim()) {
            toast({
                title: "Preencha todos os campos",
                description: "Project ID e API Token são obrigatórios",
                variant: "destructive"
            });
            return;
        }
        if (!selectedClientId) {
            toast({ title: "Selecione um cliente", variant: "destructive" });
            return;
        }

        setIsClarityLoading(true);
        try {
            const supabaseUrl = (supabase as any).supabaseUrl || import.meta.env.VITE_SUPABASE_URL;
            const supabaseKey = (supabase as any).supabaseKey || import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

            const response = await fetch(`${supabaseUrl}/functions/v1/clarity-proxy`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${supabaseKey}`,
                    'apikey': supabaseKey,
                },
                body: JSON.stringify({
                    action: 'validate',
                    clientId: selectedClientId,
                    projectId: clarityProjectId.trim(),
                    apiToken: clarityApiToken.trim(),
                }),
            });

            const data = await response.json();
            if (!response.ok || data.error) throw new Error(data.error || 'Falha ao conectar Clarity');

            toast({
                title: "Microsoft Clarity conectado!",
                description: `Project ID ${clarityProjectId.trim()} validado com sucesso.`
            });

            setClarityConnection({
                clarity_project_id: clarityProjectId.trim(),
                clarity_status: 'connected',
                clarity_connected_at: new Date().toISOString(),
                clarity_snippet_installed: false,
            });

            setClarityApiToken(""); // limpa token da UI
            refreshClients();
        } catch (error: any) {
            console.error('Error connecting Clarity:', error);
            toast({
                title: "Erro ao conectar",
                description: error.message || "Não foi possível conectar ao Microsoft Clarity",
                variant: "destructive"
            });
        } finally {
            setIsClarityLoading(false);
        }
    };

    const handleClarityDisconnect = async () => {
        if (!selectedClientId) return;
        setIsClarityLoading(true);
        try {
            const supabaseUrl = (supabase as any).supabaseUrl || import.meta.env.VITE_SUPABASE_URL;
            const supabaseKey = (supabase as any).supabaseKey || import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

            const response = await fetch(`${supabaseUrl}/functions/v1/clarity-proxy`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${supabaseKey}`,
                    'apikey': supabaseKey,
                },
                body: JSON.stringify({ action: 'disconnect', clientId: selectedClientId }),
            });
            if (!response.ok) {
                const data = await response.json();
                throw new Error(data.error || 'Falha ao desconectar');
            }

            setClarityConnection({
                clarity_project_id: null,
                clarity_status: 'disconnected',
                clarity_connected_at: null,
                clarity_snippet_installed: false,
            });
            setClarityProjectId("");

            toast({ title: "Microsoft Clarity desconectado" });
            refreshClients();
        } catch (error: any) {
            toast({
                title: "Erro ao desconectar",
                description: error.message,
                variant: "destructive"
            });
        } finally {
            setIsClarityLoading(false);
        }
    };

    const isClarityConnected = clarityConnection?.clarity_status === 'connected';

    // Save Shopify credentials (domain, client_id, client_secret)
    const handleShopifySaveCredentials = async () => {
        if (!shopifyDomain.trim() || !shopifyClientId.trim() || !shopifyClientSecret.trim() || !selectedClientId) {
            toast({ title: "Preencha todos os campos", variant: "destructive" });
            return;
        }

        setIsShopifyLoading(true);
        try {
            const domain = shopifyDomain.trim().includes('.myshopify.com')
                ? shopifyDomain.trim()
                : `${shopifyDomain.trim()}.myshopify.com`;

            const { error: updateError } = await (supabase as any)
                .from('agency_clients')
                .update({
                    shopify_domain: domain,
                    shopify_status: 'pending',
                    shopify_client_id: shopifyClientId.trim(),
                    shopify_client_secret: shopifyClientSecret.trim()
                })
                .eq('id', selectedClientId);

            if (updateError) throw updateError;

            setShopifyDomain(domain);
            setShopifyConnection({
                shopify_domain: domain,
                shopify_status: 'pending',
                shopify_shop_name: null,
                shopify_connected_at: null
            });

            toast({
                title: "Credenciais salvas!",
                description: "Agora clique em 'Verificar Conexão' para conectar.",
            });

            refreshClients();
        } catch (error: any) {
            toast({ title: "Erro", description: error.message, variant: "destructive" });
        } finally {
            setIsShopifyLoading(false);
        }
    };

    // Verify connection: trigger OAuth to get the access token
    const handleShopifyConnect = async () => {
        if (!selectedClientId || !shopifyDomain || !shopifyClientId) {
            toast({ title: "Dados incompletos", description: "Configure as credenciais primeiro.", variant: "destructive" });
            return;
        }

        setIsShopifyLoading(true);

        // 42 escopos canônicos Lever (mesma lista com que o app é criado no Dev Dashboard).
        // Antes pedia só 13 hardcoded — o token saía capado (sem markets, inventory,
        // metaobjects, translations, etc). Fonte única em @/constants/shopifyScopes.
        const scopes = LEVER_SHOPIFY_SCOPES_CSV;
        // redirect_uri tem que (a) bater exatamente com o whitelistado no app Shopify do cliente
        // e (b) rotear pro edge function do Beacon. window.location.origin resolve pro domínio
        // atual (ex: https://agencybeacon.site) e o rewrite do vercel.json manda /api/shopify/callback
        // pro shopify-oauth-callback no Supabase do Beacon. NUNCA hardcodar domínio da Lever aqui —
        // senão o token OAuth é gravado no banco errado.
        const redirectUri = `${window.location.origin}/api/shopify/callback`;
        const authUrl = `https://${shopifyDomain}/admin/oauth/authorize?client_id=${shopifyClientId}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${selectedClientId}`;

        window.location.href = authUrl;
    };

    const handleShopifyDisconnect = async () => {
        if (!selectedClientId) return;

        setIsShopifyLoading(true);
        try {
            const { error } = await (supabase as any)
                .from('agency_clients')
                .update({
                    shopify_status: 'disconnected',
                    shopify_access_token: null,
                    shopify_connected_at: null
                })
                .eq('id', selectedClientId);

            if (error) throw error;

            setShopifyConnection({
                shopify_domain: shopifyConnection?.shopify_domain || null,
                shopify_status: 'disconnected',
                shopify_shop_name: null,
                shopify_connected_at: null
            });

            toast({ title: "Shopify desconectado" });
            onConnectionChange?.('shopify', false);
            refreshClients();
        } catch (error: any) {
            toast({
                title: "Erro ao desconectar",
                description: error.message,
                variant: "destructive"
            });
        } finally {
            setIsShopifyLoading(false);
        }
    };

    const isShopifyConnected = shopifyConnection?.shopify_status === 'connected';
    const isShopifyPending = shopifyConnection?.shopify_status === 'pending';

    return (
        <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
            {/* Header Removed */}

            <div className="grid grid-cols-1 max-w-3xl gap-8">

                {/* Shopify & CartPanda Integrated Card Stack */}
                <div className="space-y-8">
                    {/* Shopify */}
                    <Card className="group relative overflow-hidden border-border/40 transition-all duration-300">
                        <CardHeader className="pb-6">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-4">
                                    <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 flex items-center justify-center border border-emerald-500/20 overflow-hidden p-2.5">
                                        <img src="https://pub-741e79c7a4b84c228594bbc296d1fbdd.r2.dev/lever-system/Logos/shopify-logo-png-transparent.png" alt="Shopify Logo" className="w-full h-full object-contain" />
                                    </div>
                                    <div className="space-y-0.5">
                                        <CardTitle className="text-lg font-bold">Shopify</CardTitle>
                                        <CardDescription className="text-xs font-medium uppercase tracking-widest opacity-70">Ecommerce Engine</CardDescription>
                                    </div>
                                </div>
                                {isShopifyConnected ? (
                                    <Badge className="bg-emerald-500/10 text-emerald-600 border-0 text-[10px] font-bold uppercase tracking-wider">
                                        Conectado
                                    </Badge>
                                ) : isShopifyPending ? (
                                    <Badge className="bg-amber-500/10 text-amber-600 border-0 text-[10px] font-bold uppercase tracking-wider">
                                        Pendente
                                    </Badge>
                                ) : null}
                            </div>
                        </CardHeader>
                        <CardContent>
                            {!isShopifyConnected && !isShopifyPending ? (
                                <div className="space-y-5">
                                    <div className="space-y-2">
                                        <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/80">Domínio da Loja</Label>
                                        <Input
                                            placeholder="ex: minha-loja.myshopify.com"
                                            value={shopifyDomain}
                                            onChange={(e) => setShopifyDomain(e.target.value)}
                                            className="bg-muted/10 border-border/50 focus:ring-primary/20 transition-all rounded-xl h-11 font-mono text-xs"
                                            disabled={isShopifyLoading}
                                        />
                                    </div>
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                        <div className="space-y-2">
                                            <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/80">Client ID</Label>
                                            <Input
                                                placeholder="Shopify Partners → Credenciais"
                                                value={shopifyClientId}
                                                onChange={(e) => setShopifyClientId(e.target.value)}
                                                className="bg-muted/10 border-border/50 focus:ring-primary/20 transition-all rounded-xl h-11 font-mono text-xs"
                                                disabled={isShopifyLoading}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/80">Client Secret</Label>
                                            <Input
                                                type="password"
                                                placeholder="Shopify Partners → Credenciais"
                                                value={shopifyClientSecret}
                                                onChange={(e) => setShopifyClientSecret(e.target.value)}
                                                className="bg-muted/10 border-border/50 focus:ring-primary/20 transition-all rounded-xl h-11 font-mono text-xs"
                                                disabled={isShopifyLoading}
                                            />
                                        </div>
                                    </div>
                                    <Button
                                        onClick={handleShopifySaveCredentials}
                                        disabled={!shopifyDomain || !shopifyClientId || !shopifyClientSecret || isShopifyLoading}
                                        className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 font-bold"
                                    >
                                        {isShopifyLoading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Store className="w-4 h-4 mr-2" />}
                                        Salvar Credenciais
                                    </Button>
                                    <p className="text-[10px] text-center text-muted-foreground/60">
                                        Credenciais do app criado no Shopify Partners para este cliente
                                    </p>
                                </div>
                            ) : !isShopifyConnected && isShopifyPending ? (
                                <div className="space-y-4">
                                    <div className="p-4 rounded-2xl bg-amber-500/[0.05] border border-amber-500/20 space-y-3">
                                        <div className="flex items-center gap-3">
                                            <div className="w-10 h-10 rounded-full bg-amber-500/10 flex items-center justify-center border border-amber-500/20">
                                                <AlertCircle className="w-5 h-5 text-amber-600" />
                                            </div>
                                            <div className="flex-1 min-w-0">
                                                <p className="font-bold text-sm">Aguardando verificação</p>
                                                <p className="text-xs text-muted-foreground truncate">
                                                    {shopifyConnection?.shopify_domain || shopifyDomain}
                                                </p>
                                            </div>
                                        </div>
                                        <p className="text-xs text-muted-foreground">
                                            Instale o app na loja pelo Shopify Partners, depois clique em verificar.
                                        </p>
                                    </div>
                                    <Button
                                        onClick={handleShopifyConnect}
                                        disabled={isShopifyLoading}
                                        className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 font-bold"
                                    >
                                        {isShopifyLoading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <RefreshCw className="w-4 h-4 mr-2" />}
                                        Verificar Conexão
                                    </Button>
                                    <button
                                        onClick={() => {
                                            setShopifyConnection(prev => prev ? { ...prev, shopify_status: 'disconnected' } : null);
                                        }}
                                        className="w-full text-[10px] text-center font-medium text-muted-foreground/60 hover:text-muted-foreground transition-colors cursor-pointer"
                                    >
                                        Reconfigurar credenciais
                                    </button>
                                </div>
                            ) : (
                                <div className="p-4 rounded-2xl bg-emerald-500/[0.03] border border-emerald-500/10 space-y-4">
                                    <div className="flex items-center gap-4">
                                        <div className="w-12 h-12 rounded-full bg-emerald-500/10 flex items-center justify-center border border-emerald-500/20">
                                            <Check className="w-6 h-6 text-emerald-600" />
                                        </div>
                                        <div className="flex-1 min-w-0">
                                            <p className="font-black text-sm text-emerald-900 dark:text-emerald-100">
                                                {shopifyConnection?.shopify_shop_name || 'Loja Ativa'}
                                            </p>
                                            <p className="text-xs font-semibold text-muted-foreground truncate">
                                                {shopifyConnection?.shopify_domain}
                                            </p>
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-2 pt-2 border-t border-emerald-500/10">
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            className="flex-1 h-9 rounded-xl text-emerald-600 hover:bg-emerald-500/10 font-bold"
                                            onClick={() => window.open(`https://${shopifyConnection?.shopify_domain}/admin`, '_blank')}
                                        >
                                            <ExternalLink className="w-3.5 h-3.5 mr-2" />
                                            Dashboard
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            className="h-9 w-9 rounded-xl text-muted-foreground hover:text-red-500 hover:bg-red-500/5 tranistion-colors"
                                            onClick={handleShopifyDisconnect}
                                            disabled={isShopifyLoading}
                                        >
                                            <Unlink className="w-4 h-4" />
                                        </Button>
                                    </div>
                                </div>
                            )}
                        </CardContent>
                    </Card>

                    {/* CartPanda + Clarity — ocultos no modo onlyShopify */}
                    {!onlyShopify && (<>
                    <Card className="group relative overflow-hidden border-border/40 transition-all duration-300">
                        <CardHeader className="pb-6">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-4">
                                    <div className="w-12 h-12 rounded-2xl overflow-hidden shadow-sm flex items-center justify-center flex-shrink-0">
                                        <img src="https://pub-741e79c7a4b84c228594bbc296d1fbdd.r2.dev/lever-system/Logos/cartpanda.avif" alt="CartPanda Logo" className="w-full h-full object-cover" />
                                    </div>
                                    <div className="space-y-0.5">
                                        <CardTitle className="text-lg font-bold">CartPanda</CardTitle>
                                        <CardDescription className="text-xs font-medium uppercase tracking-widest opacity-70">Checkout de Pagamento</CardDescription>
                                    </div>
                                </div>
                                {isCartPandaConnected && (
                                    <Badge className="bg-blue-500/10 text-blue-600 border-0 text-[10px] font-bold uppercase tracking-wider">
                                        Ativo
                                    </Badge>
                                )}
                            </div>
                        </CardHeader>
                        <CardContent>
                            {!isCartPandaConnected ? (
                                <div className="space-y-5">
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                        <div className="space-y-2">
                                            <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/80">Slug da Loja</Label>
                                            <Input
                                                placeholder="ex: minhaloja"
                                                value={cartpandaStoreSlug}
                                                onChange={(e) => setCartpandaStoreSlug(e.target.value)}
                                                className="bg-muted/10 border-border/50 rounded-xl h-11 transition-all"
                                                disabled={isCartPandaLoading}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/80">Bearer Token</Label>
                                            <Input
                                                type="password"
                                                placeholder="Token secreto"
                                                value={cartpandaBearerToken}
                                                onChange={(e) => setCartpandaBearerToken(e.target.value)}
                                                className="bg-muted/10 border-border/50 rounded-xl h-11 transition-all"
                                                disabled={isCartPandaLoading}
                                            />
                                        </div>
                                    </div>
                                    <Button
                                        onClick={handleCartPandaConnect}
                                        disabled={!cartpandaStoreSlug || !cartpandaBearerToken || isCartPandaLoading}
                                        className="w-full h-11 rounded-xl bg-blue-600 hover:bg-blue-700 font-bold text-white shadow-sm hover:shadow-md transition-all"
                                    >
                                        {isCartPandaLoading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Zap className="w-4 h-4 mr-2 text-white/90" />}
                                        Autenticar Integração
                                    </Button>
                                </div>
                            ) : (
                                <div className="p-4 rounded-2xl bg-blue-500/[0.03] border border-blue-500/10 space-y-4">
                                    <div className="flex items-center gap-4">
                                        <div className="w-12 h-12 rounded-full bg-blue-500/10 flex items-center justify-center border border-blue-500/20">
                                            <Check className="w-6 h-6 text-blue-600" />
                                        </div>
                                        <div className="flex-1 min-w-0">
                                            <p className="font-black text-sm text-blue-900 dark:text-blue-100">
                                                {cartpandaConnection?.cartpanda_store_name || 'CartPanda Store'}
                                            </p>
                                            <p className="text-xs font-semibold text-muted-foreground truncate">
                                                {cartpandaConnection?.cartpanda_store_slug}.mycartpanda.com
                                            </p>
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-2 pt-2 border-t border-blue-500/10">
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            className="flex-1 h-9 rounded-xl text-blue-600 hover:bg-blue-500/10 font-bold"
                                            onClick={() => window.open(`https://${cartpandaConnection?.cartpanda_store_slug}.mycartpanda.com`, '_blank')}
                                        >
                                            <ExternalLink className="w-3.5 h-3.5 mr-2" />
                                            Admin
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            className="h-9 w-9 rounded-xl text-muted-foreground hover:text-red-500 hover:bg-red-500/5 transition-colors"
                                            onClick={handleCartPandaDisconnect}
                                            disabled={isCartPandaLoading}
                                        >
                                            <Unlink className="w-4 h-4" />
                                        </Button>
                                    </div>
                                </div>
                            )}
                        </CardContent>
                    </Card>

                    {/* Microsoft Clarity */}
                    <Card className="group relative overflow-hidden border-border/40 transition-all duration-300">
                        <CardHeader className="pb-6">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-4">
                                    <div className="w-12 h-12 rounded-2xl bg-purple-500/10 flex items-center justify-center flex-shrink-0 border border-purple-500/20">
                                        <svg viewBox="0 0 32 32" className="w-7 h-7 text-purple-600" fill="currentColor">
                                            <path d="M16 4L4 12v8l12 8 12-8v-8L16 4zm0 4.5l8 5.3v4.4l-8 5.3-8-5.3v-4.4l8-5.3z"/>
                                        </svg>
                                    </div>
                                    <div className="space-y-0.5">
                                        <CardTitle className="text-lg font-bold">Microsoft Clarity</CardTitle>
                                        <CardDescription className="text-xs font-medium uppercase tracking-widest opacity-70">Heatmap & Sessions</CardDescription>
                                    </div>
                                </div>
                                {isClarityConnected && (
                                    <Badge className="bg-purple-500/10 text-purple-600 border-0 text-[10px] font-bold uppercase tracking-wider">
                                        Ativo
                                    </Badge>
                                )}
                            </div>
                        </CardHeader>
                        <CardContent>
                            {!isClarityConnected ? (
                                <div className="space-y-5">
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                        <div className="space-y-2">
                                            <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/80">Project ID</Label>
                                            <Input
                                                placeholder="ex: abc123xyz"
                                                value={clarityProjectId}
                                                onChange={(e) => setClarityProjectId(e.target.value)}
                                                className="bg-muted/10 border-border/50 rounded-xl h-11 transition-all"
                                                disabled={isClarityLoading}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <Label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/80">API Token</Label>
                                            <Input
                                                type="password"
                                                placeholder="JWT do Data Export"
                                                value={clarityApiToken}
                                                onChange={(e) => setClarityApiToken(e.target.value)}
                                                className="bg-muted/10 border-border/50 rounded-xl h-11 transition-all"
                                                disabled={isClarityLoading}
                                            />
                                        </div>
                                    </div>
                                    <p className="text-[11px] text-muted-foreground/80 leading-relaxed">
                                        Gere o token em <span className="font-semibold">Clarity → Settings → Data Export → Generate new API token</span>. Limite: 10 requests/dia/projeto.
                                    </p>
                                    <Button
                                        onClick={handleClarityConnect}
                                        disabled={!clarityProjectId || !clarityApiToken || isClarityLoading}
                                        className="w-full h-11 rounded-xl bg-purple-600 hover:bg-purple-700 font-bold text-white shadow-sm hover:shadow-md transition-all"
                                    >
                                        {isClarityLoading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Zap className="w-4 h-4 mr-2 text-white/90" />}
                                        Autenticar Integração
                                    </Button>
                                </div>
                            ) : (
                                <div className="p-4 rounded-2xl bg-purple-500/[0.03] border border-purple-500/10 space-y-4">
                                    <div className="flex items-center gap-4">
                                        <div className="w-12 h-12 rounded-full bg-purple-500/10 flex items-center justify-center border border-purple-500/20">
                                            <Check className="w-6 h-6 text-purple-600" />
                                        </div>
                                        <div className="flex-1 min-w-0">
                                            <p className="font-black text-sm text-purple-900 dark:text-purple-100">
                                                Clarity Project conectado
                                            </p>
                                            <p className="text-xs font-semibold text-muted-foreground truncate">
                                                ID: {clarityConnection?.clarity_project_id}
                                            </p>
                                            {!clarityConnection?.clarity_snippet_installed && (
                                                <p className="text-[10px] mt-1 text-amber-600 font-medium">
                                                    ⚠ Snippet ainda não injetado no tema. Rode `node .claude/skills/clarity/inject-snippet.mjs &lt;cliente&gt;` ou injete manualmente.
                                                </p>
                                            )}
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-2 pt-2 border-t border-purple-500/10">
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            className="flex-1 h-9 rounded-xl text-purple-600 hover:bg-purple-500/10 font-bold"
                                            onClick={() => window.open(`https://clarity.microsoft.com/projects/view/${clarityConnection?.clarity_project_id}/dashboard`, '_blank')}
                                        >
                                            <ExternalLink className="w-3.5 h-3.5 mr-2" />
                                            Dashboard
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            className="h-9 w-9 rounded-xl text-muted-foreground hover:text-red-500 hover:bg-red-500/5 transition-colors"
                                            onClick={handleClarityDisconnect}
                                            disabled={isClarityLoading}
                                        >
                                            <Unlink className="w-4 h-4" />
                                        </Button>
                                    </div>
                                </div>
                            )}
                        </CardContent>
                    </Card>
                    </>)}
                </div>
            </div>
        </div>
    );
}
