import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Loader2, Plus, Crown, KeyRound, User, AlertTriangle, AlertCircle, CheckCircle2, Store, ExternalLink, MessageCircle, QrCode, RefreshCw, Zap, Unlink, Phone, Calendar, HardDrive, Video } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import metaIcon from "@/assets/meta.svg";
import googleAdsIcon from "@/assets/google-ads.svg";
import shopifyIcon from "@/assets/shopify.svg";
import { useDashboard } from "@/contexts/DashboardContext";
import { usePermissions } from "@/contexts/PermissionsContext";
import { IntegrationCard } from "@/components/ui/IntegrationCard";
import { cn } from "@/lib/utils";
import { GoogleIntegrationService } from "@/services/googleIntegrationService";
import { getEdgeErrorMessage } from "@/lib/edgeError";

// ─────────────────────────── Meta Ads: perfis do Facebook (multi-BM) ───────────────────────────
// Tudo passa pelas edges: meta-connections (conectar o app por token, listar,
// atualizar contas, desconectar, definir padrão) e meta-oauth-start (login pelo
// Facebook, só com VITE_META_OAUTH_ENABLED='true'). O navegador nunca lê token
// de volta nem grava em fb_connections/ad_accounts: o token digitado vive só no
// state do diálogo até o envio.

// Login pelo Facebook (OAuth) desligado por padrão: a conexão é por token do app.
const META_OAUTH_ENABLED = import.meta.env.VITE_META_OAUTH_ENABLED === "true";

// Mesmo formato que a edge valida (lá é a regra; aqui é só para orientar a digitação).
const META_TOKEN_RE = /^[A-Za-z0-9_\-|]{40,600}$/;

type MetaProfileStatus = "connected" | "disconnected" | "expired";

interface MetaProfile {
  id: string;
  name: string;
  fb_user_id: string | null;
  status: MetaProfileStatus | string;
  expires_at: string | null;
  is_default: boolean;
  created_at: string | null;
  accounts: number;
  businesses: { id: string | null; name: string | null; accounts: number }[];
}

interface MetaProfilesList {
  profiles: MetaProfile[];
  max_profiles: number;
  connected_count: number;
  accounts_without_profile: number;
}

interface ConnectTokenResult {
  ok: boolean;
  connection_id: string;
  profile_name: string;
  is_default: boolean;
  accounts: { found: number; linked: number; keptOther: number; truncated: boolean } | null;
  warning?: string;
}

type RefreshResult =
  | { connection_id: string; name: string; ok: true; result: { found: number; linked: number; keptOther: number; truncated: boolean } }
  | { connection_id: string; name: string; ok: false; error: string };

// Códigos fixos devolvidos pelo fb-oauth-callback em ?meta=error&motivo=...
const META_OAUTH_ERRORS: Record<string, string> = {
  desativado: "Login pelo Facebook desativado neste ambiente. Use a conexão por token do app.",
  cancelado: "A conexão foi cancelada no Facebook.",
  link_invalido: "O link de conexão expirou, já foi usado ou é inválido. Clique em conectar de novo.",
  config: "A integração com o Facebook não está configurada no servidor.",
  codigo_invalido: "O Facebook devolveu um código inválido. Tente de novo.",
  troca_token: "O Facebook recusou a autorização. Tente de novo.",
  perfil: "Não foi possível ler os dados do perfil no Facebook.",
  sem_acesso: "Seu usuário não tem permissão para conectar perfis neste workspace.",
  limite: "O limite de perfis conectados deste workspace foi atingido. Desconecte um perfil antes.",
  salvar: "Não foi possível salvar o perfil. Tente de novo.",
  interno: "Erro inesperado ao conectar o perfil. Tente de novo.",
};

const FBProfilesSection = () => {
  const { toast } = useToast();
  const { workspaceId, refreshProfiles } = useDashboard();
  const [searchParams, setSearchParams] = useSearchParams();
  const [list, setList] = useState<MetaProfilesList | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isConnecting, setIsConnecting] = useState(false);
  // id do perfil em ação, ou "all" para atualizar todos.
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toDisconnect, setToDisconnect] = useState<MetaProfile | null>(null);
  // Conexão por token do app: só dono/admin (a edge confere de novo).
  const { isAdmin, isLoading: isLoadingPermissions } = usePermissions();
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  const [tokenValue, setTokenValue] = useState("");
  const [isSavingToken, setIsSavingToken] = useState(false);

  const invokeConnections = async <T,>(body: Record<string, unknown>): Promise<T> => {
    const { data, error } = await supabase.functions.invoke("meta-connections", {
      body: { ...body, ...(workspaceId ? { workspace_id: workspaceId } : {}) },
    });
    if (error) throw new Error(await getEdgeErrorMessage(error, "Falha ao falar com o servidor."));
    return data as T;
  };

  const loadProfiles = async () => {
    if (!workspaceId) return;
    setIsLoading(true);
    try {
      setList(await invokeConnections<MetaProfilesList>({ action: "list" }));
    } catch (err) {
      toast({ title: "Erro ao carregar perfis do Facebook", description: (err as Error).message, variant: "destructive" });
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    setList(null);
    loadProfiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  // Retorno do fb-oauth-callback: ?meta=success|error (+ contagens ou motivo).
  useEffect(() => {
    const meta = searchParams.get("meta");
    if (!meta) return;

    if (meta === "success") {
      const descoberta = searchParams.get("descoberta");
      const contas = Number.parseInt(searchParams.get("contas") ?? "", 10);
      const novas = Number.parseInt(searchParams.get("novas") ?? "", 10);
      let description = "Perfil do Facebook conectado.";
      if (descoberta === "falhou") {
        description += " Não deu para ler as contas de anúncio agora: use \"Atualizar contas\".";
      } else if (Number.isFinite(contas)) {
        description += ` ${contas} conta(s) encontrada(s)${Number.isFinite(novas) ? `, ${novas} passaram a usar este perfil` : ""}.`;
        if (descoberta === "parcial") description += " A lista veio incompleta; use \"Atualizar contas\" para completar.";
      }
      toast({ title: "Meta conectado", description });
      loadProfiles();
      refreshProfiles();
    } else {
      const motivo = searchParams.get("motivo") ?? "interno";
      toast({
        title: "Não foi possível conectar o Facebook",
        description: META_OAUTH_ERRORS[motivo] ?? META_OAUTH_ERRORS.interno,
        variant: "destructive",
      });
    }

    const next = new URLSearchParams(searchParams);
    ["meta", "motivo", "contas", "novas", "descoberta"].forEach((k) => next.delete(k));
    setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const handleConnectProfile = async () => {
    if (!workspaceId) {
      toast({ title: "Erro", description: "Nenhum workspace selecionado.", variant: "destructive" });
      return;
    }
    setIsConnecting(true);
    try {
      const { data, error } = await supabase.functions.invoke("meta-oauth-start", { body: { workspace_id: workspaceId } });
      if (error) throw new Error(await getEdgeErrorMessage(error, "Não foi possível iniciar a conexão com o Facebook."));
      const url = typeof data?.url === "string" ? data.url : "";
      // Só segue para o dialog oficial do Facebook.
      if (!url.startsWith("https://www.facebook.com/")) throw new Error("Resposta inesperada do servidor.");
      window.location.href = url;
    } catch (err) {
      toast({ title: "Erro ao conectar", description: (err as Error).message, variant: "destructive" });
      setIsConnecting(false);
    }
  };

  const closeTokenDialog = () => {
    setTokenDialogOpen(false);
    setTokenValue("");
  };

  const handleConnectToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = tokenValue.trim();
    if (!workspaceId) {
      toast({ title: "Erro", description: "Nenhum workspace selecionado.", variant: "destructive" });
      return;
    }
    if (!META_TOKEN_RE.test(token)) return;
    setIsSavingToken(true);
    try {
      const r = await invokeConnections<ConnectTokenResult>({ action: "connect_token", token });
      closeTokenDialog();
      let description = `${r.profile_name} conectado${r.is_default ? " como perfil padrão" : ""}.`;
      if (r.accounts) {
        description += ` ${r.accounts.found} conta(s) encontrada(s), ${r.accounts.linked} passaram a usar este perfil.`;
        if (r.accounts.truncated) description += " A lista veio incompleta; use \"Atualizar contas\" para completar.";
      }
      if (r.warning) description += ` ${r.warning}`;
      toast({ title: "Meta conectado", description });
      await loadProfiles();
      refreshProfiles();
    } catch (err) {
      toast({ title: "Erro ao conectar o app", description: (err as Error).message, variant: "destructive" });
    } finally {
      // O token não fica no state depois do envio, com sucesso ou erro.
      setTokenValue("");
      setIsSavingToken(false);
    }
  };

  // Caminho de conexão da tela: login pelo Facebook se estiver ligado; senão o
  // token do app, que só dono/admin pode usar.
  const startConnect = META_OAUTH_ENABLED
    ? handleConnectProfile
    : isAdmin
      ? () => setTokenDialogOpen(true)
      : undefined;

  // ProfileSwitcher e ConnectionsHub mandam para /connections?action=connect.
  useEffect(() => {
    if (searchParams.get("action") !== "connect" || !workspaceId) return;
    // Sem o login pelo Facebook, quem decide é o cargo: espera as permissões.
    if (!META_OAUTH_ENABLED && isLoadingPermissions) return;
    const next = new URLSearchParams(searchParams);
    next.delete("action");
    setSearchParams(next, { replace: true });
    if (startConnect) {
      startConnect();
    } else {
      toast({
        title: "Sem permissão para conectar",
        description: "Só o dono ou um administrador do workspace conecta o app da Meta.",
        variant: "destructive",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, workspaceId, isLoadingPermissions]);

  const handleRefresh = async (profile?: MetaProfile) => {
    setBusyId(profile?.id ?? "all");
    try {
      const { results } = await invokeConnections<{ results: RefreshResult[] }>({
        action: "refresh",
        ...(profile ? { connection_id: profile.id } : {}),
      });
      const falhas = results.filter((r): r is Extract<RefreshResult, { ok: false }> => !r.ok);
      const encontradas = results.reduce((n, r) => n + (r.ok ? r.result.found : 0), 0);
      if (falhas.length === 0) {
        toast({ title: "Contas atualizadas", description: `${encontradas} conta(s) encontrada(s) em ${results.length} perfil(is).` });
      } else {
        toast({
          title: "Atualização com falhas",
          description: falhas.map((f) => `${f.name}: ${f.error}`).join(" "),
          variant: "destructive",
        });
      }
      await loadProfiles();
    } catch (err) {
      toast({ title: "Erro ao atualizar contas", description: (err as Error).message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const handleSetDefault = async (profile: MetaProfile) => {
    setBusyId(profile.id);
    try {
      await invokeConnections({ action: "set_default", connection_id: profile.id });
      toast({ title: "Perfil padrão atualizado", description: `${profile.name} agora é o perfil padrão.` });
      await loadProfiles();
      refreshProfiles();
    } catch (err) {
      toast({ title: "Erro ao definir padrão", description: (err as Error).message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const handleDisconnect = async (profile: MetaProfile) => {
    setToDisconnect(null);
    setBusyId(profile.id);
    try {
      const r = await invokeConnections<{ accounts_released: number }>({ action: "disconnect", connection_id: profile.id });
      const outrosConectados = (list?.profiles ?? []).some((p) => p.id !== profile.id && p.status === "connected");
      toast({
        title: "Perfil desconectado",
        description: r.accounts_released > 0
          ? `${r.accounts_released} conta(s) ficaram sem perfil.${outrosConectados ? " Buscando nos outros perfis conectados..." : " Conecte outro perfil que tenha acesso a elas."}`
          : `${profile.name} foi desconectado.`,
      });
      refreshProfiles();
      // Tenta reassociar as contas soltas a outro perfil conectado que também as enxergue.
      if (r.accounts_released > 0 && outrosConectados) {
        await handleRefresh();
      } else {
        await loadProfiles();
      }
    } catch (err) {
      toast({ title: "Erro ao desconectar", description: (err as Error).message, variant: "destructive" });
    } finally {
      setBusyId(null);
    }
  };

  const profiles = list?.profiles ?? [];
  const connectedCount = list?.connected_count ?? 0;
  const maxProfiles = list?.max_profiles ?? 0;
  const canAddProfile = !!list && connectedCount < maxProfiles;
  const tokenFormatOk = META_TOKEN_RE.test(tokenValue.trim());
  // Sem perfil conectado e sem login pelo Facebook, o botão principal do card já
  // é o do token; nos outros casos ele aparece na linha de ações.
  const showTokenButton = isAdmin && (META_OAUTH_ENABLED || connectedCount > 0);
  const showAddProfile = META_OAUTH_ENABLED && canAddProfile && profiles.length > 0;

  const statusLabel = (p: MetaProfile) => {
    if (p.status === "connected") {
      return p.expires_at ? `Expira em ${new Date(p.expires_at).toLocaleDateString("pt-BR")}` : "Conectado";
    }
    return p.status === "expired" ? "Acesso expirado: reconecte" : "Desconectado: reconecte para usar";
  };

  return (
    <IntegrationCard
      icon={metaIcon}
      title="Meta Ads"
      description={META_OAUTH_ENABLED
        ? "Conecte um ou mais perfis do Facebook. Cada conta de anúncio usa o perfil que tem acesso a ela, de qualquer BM."
        : "Conecte o app da Meta com o token do usuário do sistema. Cada conta de anúncio usa o perfil que tem acesso a ela, de qualquer BM."}
      status={connectedCount > 0 ? "connected" : "disconnected"}
      onConnect={startConnect}
      isLoading={isConnecting}
      actionLabel={META_OAUTH_ENABLED
        ? "Conectar perfil do Facebook"
        : isAdmin ? "Conectar app (token)" : "Conexão feita pelo dono ou admin"}
      className="h-full"
      footer={list && <span>Perfis conectados: {connectedCount}/{maxProfiles}</span>}
    >
      <div className="space-y-4">
        {isLoading && !list ? (
          <div className="flex justify-center py-4">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : profiles.length > 0 ? (
          <div className="space-y-3">
            {profiles.map((profile) => {
              const ativo = profile.status === "connected";
              const ocupado = busyId === profile.id || busyId === "all";
              return (
                <div
                  key={profile.id}
                  className={cn(
                    "p-3 border rounded-xl space-y-2 transition-colors",
                    ativo ? "border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/50" : "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50"
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <Avatar className="h-10 w-10 shrink-0 border border-border/50 rounded-xl">
                        <AvatarFallback className="bg-blue-600 text-white font-bold rounded-xl">
                          {profile.name.charAt(0) || "M"}
                        </AvatarFallback>
                      </Avatar>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 mb-0.5">
                          <p className="font-semibold text-sm truncate">{profile.name}</p>
                          {ativo ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                          ) : (
                            <AlertTriangle className="w-4 h-4 text-amber-500 flex-shrink-0" />
                          )}
                          {profile.is_default && (
                            <Badge variant="secondary" className="h-5 px-1.5 text-[10px] gap-1">
                              <Crown className="w-3 h-3" /> Padrão
                            </Badge>
                          )}
                        </div>
                        <p className="text-[10px] text-muted-foreground">
                          {statusLabel(profile)} · {profile.accounts} conta(s)
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1">
                      {ativo ? (
                        <>
                          {/* Trocar o padrão e desconectar: só dono/admin (a edge também barra). */}
                          {isAdmin && !profile.is_default && (
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Definir como padrão"
                              aria-label={`Definir ${profile.name} como padrão`}
                              className="h-8 w-8 rounded-xl text-muted-foreground hover:text-amber-600 hover:bg-amber-500/10 active:scale-95"
                              disabled={ocupado}
                              onClick={() => handleSetDefault(profile)}
                            >
                              <Crown className="w-4 h-4" />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Atualizar contas deste perfil"
                            aria-label={`Atualizar contas de ${profile.name}`}
                            className="h-8 w-8 rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted active:scale-95"
                            disabled={ocupado}
                            onClick={() => handleRefresh(profile)}
                          >
                            <RefreshCw className={cn("w-4 h-4", ocupado && "animate-spin")} />
                          </Button>
                          {isAdmin && (
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Desconectar perfil"
                              aria-label={`Desconectar ${profile.name}`}
                              className="h-8 w-8 rounded-xl text-muted-foreground hover:text-red-600 hover:bg-red-500/10 active:scale-95"
                              disabled={ocupado}
                              onClick={() => setToDisconnect(profile)}
                            >
                              <Unlink className="w-4 h-4" />
                            </Button>
                          )}
                        </>
                      ) : startConnect && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 rounded-xl text-xs hover:bg-muted active:scale-95"
                          disabled={isConnecting}
                          onClick={startConnect}
                        >
                          Reconectar
                        </Button>
                      )}
                    </div>
                  </div>

                  {ativo && profile.businesses.length > 0 && (
                    <div className="flex flex-wrap gap-1 pl-[52px]">
                      {profile.businesses.map((bm) => (
                        <Badge key={bm.id ?? "sem-bm"} variant="outline" className="text-[10px] font-normal">
                          {bm.name || "Sem BM"} · {bm.accounts}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}

            {(list?.accounts_without_profile ?? 0) > 0 && (
              <div className="flex items-start gap-2 p-3 rounded-xl border border-amber-500/30 bg-amber-500/5 text-xs text-amber-700 dark:text-amber-400">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  {list!.accounts_without_profile} conta(s) de anúncio estão sem perfil conectado. Reconecte o perfil que tem acesso a elas ou use "Atualizar contas".
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="text-center py-6 text-muted-foreground text-sm">
            {META_OAUTH_ENABLED
              ? "Nenhum perfil do Facebook conectado. Conecte o perfil que é admin das BMs das lojas."
              : "Nenhum app da Meta conectado. Conecte com o token do usuário do sistema do Business Manager que enxerga as contas das lojas."}
          </div>
        )}

        {!!list && (connectedCount > 0 || showAddProfile || showTokenButton) && (
          <div className="flex flex-col sm:flex-row gap-2">
            {connectedCount > 0 && (
              <Button
                variant="outline"
                className="flex-1 rounded-xl hover:bg-muted active:scale-[0.98]"
                disabled={busyId !== null}
                onClick={() => handleRefresh()}
              >
                <RefreshCw className={cn("w-4 h-4 mr-2", busyId === "all" && "animate-spin")} />
                Atualizar contas
              </Button>
            )}
            {showAddProfile && (
              <Button
                variant="outline"
                className="flex-1 border-dashed rounded-xl hover:bg-muted active:scale-[0.98]"
                disabled={isConnecting}
                onClick={handleConnectProfile}
              >
                <Plus className="w-4 h-4 mr-2" />
                Adicionar outro perfil
              </Button>
            )}
            {showTokenButton && (
              <Button
                variant="outline"
                className="flex-1 border-dashed rounded-xl hover:bg-muted active:scale-[0.98]"
                disabled={isSavingToken}
                onClick={() => setTokenDialogOpen(true)}
              >
                {isSavingToken ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 mr-2" />}
                Conectar app (token)
              </Button>
            )}
          </div>
        )}
      </div>

      <Dialog open={tokenDialogOpen} onOpenChange={(open) => { if (!open && !isSavingToken) closeTokenDialog(); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Conectar app (token)</DialogTitle>
            <DialogDescription>
              Token do usuário do sistema do seu Business Manager, gerado com validade "Nunca". Fica guardado só no servidor.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleConnectToken} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="meta-app-token">Token</Label>
              <Input
                id="meta-app-token"
                // Não é type="password": o navegador ofereceria salvar o token como senha
                // do site. Texto mascarado por CSS e marcado para os gerenciadores ignorarem.
                type="text"
                className="[-webkit-text-security:disc]"
                autoComplete="off"
                data-1p-ignore
                data-lpignore="true"
                data-form-type="other"
                spellCheck={false}
                autoFocus
                value={tokenValue}
                onChange={(e) => setTokenValue(e.target.value)}
                disabled={isSavingToken}
                aria-invalid={tokenValue.trim() !== "" && !tokenFormatOk}
                aria-describedby={tokenValue.trim() !== "" && !tokenFormatOk ? "meta-app-token-erro" : undefined}
              />
              {tokenValue.trim() !== "" && !tokenFormatOk && (
                <p id="meta-app-token-erro" className="text-xs text-destructive">
                  O token tem de 40 a 600 caracteres, só letras, números, "_", "-" e "|".
                </p>
              )}
            </div>
            <DialogFooter className="gap-2 sm:gap-0">
              <Button
                type="button"
                variant="outline"
                className="rounded-xl hover:bg-muted active:scale-[0.98]"
                disabled={isSavingToken}
                onClick={closeTokenDialog}
              >
                Cancelar
              </Button>
              <Button
                type="submit"
                className="rounded-xl hover:opacity-90 active:scale-[0.98]"
                disabled={isSavingToken || !tokenFormatOk}
              >
                {isSavingToken && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                {isSavingToken ? "Conectando..." : "Conectar"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!toDisconnect} onOpenChange={(open) => !open && setToDisconnect(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Desconectar {toDisconnect?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              O acesso deste perfil é apagado do sistema. As {toDisconnect?.accounts ?? 0} conta(s) que usam este perfil ficam sem perfil até outro perfil conectado que tenha acesso a elas ser atualizado. As lojas continuam com as mesmas contas marcadas.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700 active:bg-red-800 text-white"
              onClick={() => toDisconnect && handleDisconnect(toDisconnect)}
            >
              Desconectar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </IntegrationCard>
  );
};

const Connections = ({ embedded = false }: { embedded?: boolean }) => {
  const { t, i18n } = useTranslation();
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const { toast } = useToast();
  const { selectedAccountId } = useDashboard();

  // SHOPIFY STATES
  const [shopifyConfig, setShopifyConfig] = useState<any>(null);
  const [shopifyDomain, setShopifyDomain] = useState('');
  const [isShopifyLoading, setIsShopifyLoading] = useState(false);

  // WHATSAPP STATES
  const [whatsappStatus, setWhatsappStatus] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected');
  const [showQRCode, setShowQRCode] = useState(false);
  const [qrCodeData, setQrCodeData] = useState<string | null>(null);
  const [isWhatsAppLoading, setIsWhatsAppLoading] = useState(false);
  const [whatsappConnection, setWhatsappConnection] = useState<any>(null);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [connectionMethod, setConnectionMethod] = useState<'qrcode' | 'pairing'>('qrcode');

  // GOOGLE STATES
  const [googleStatus, setGoogleStatus] = useState<'disconnected' | 'connected'>('disconnected');
  const [googleConnection, setGoogleConnection] = useState<any>(null);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);

  const EVOLUTION_API_URL = 'https://evo.jotabot.site';
  const EVOLUTION_API_KEY = 'JotaBotEVO2025_API_Key_Definitiva';
  const EVOLUTION_MANAGER_URL = 'https://evo.jotabot.site/manager/';

  const refreshWhatsAppStatus = async () => {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const { data, error } = await (supabase as any)
        .from('whatsapp_connections')
        .select('*')
        .eq('user_id', user.id)
        .maybeSingle();

      if (!error && data) {
        setWhatsappConnection(data);
        setWhatsappStatus(data.status as any);
      }
    } catch (err) {
      console.error('Error refreshing WhatsApp status:', err);
    }
  };

  const handleWhatsAppConnect = async () => {
    const LOG_TAG = '[WHATSAPP v2.2.3-FIX]';
    console.log(`%c${LOG_TAG} Direct API Connect`, 'background: #222; color: #bada55; font-size: 20px');
    setIsWhatsAppLoading(true);
    setQrCodeData(null);
    setShowQRCode(false);

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const instanceName = `user${user.id.substring(0, 8)}`.replace(/[^a-zA-Z0-9]/g, '');
      console.log('[WHATSAPP] Target Instance:', instanceName);

      // 1. Tentar criar/verificar instância
      const createRes = await fetch(`${EVOLUTION_API_URL}/instance/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': EVOLUTION_API_KEY },
        body: JSON.stringify({ instanceName, qrcode: true, integration: 'WHATSAPP-BAILEYS' })
      });

      const createData = await createRes.json();
      console.log(`${LOG_TAG} Create Result (${createRes.status}):`, JSON.stringify(createData, null, 2));

      let qrBase64 = null;

      if (createRes.ok) {
        // Evolution v2.x returns QR in instance.qrcode.base64 or top-level qrcode.base64
        qrBase64 = createData.instance?.qrcode?.base64 || createData.qrcode?.base64 || createData.base64 || createData.code;
      } else if (createRes.status === 403 || createRes.status === 409 || createData.error?.includes('exists')) {
        console.log('[WHATSAPP] Instance exists, checking status first...');

        // 2. Antes de pedir QR, ver se já não está aberto
        const statusRes = await fetch(`${EVOLUTION_API_URL}/instance/connectionState/${instanceName}`, {
          headers: { 'apikey': EVOLUTION_API_KEY }
        });
        const statusData = await statusRes.json();
        console.log('[WHATSAPP] Current Status:', statusData);

        if (statusData.instance?.state === 'open' || statusData.state === 'open') {
          setWhatsappStatus('connected');
          toast({ title: "WhatsApp Conectado!", description: "Sua instância já está ativa." });
          refreshWhatsAppStatus();
          setIsWhatsAppLoading(false);
          return;
        }

        // 3. Se não está aberto, pedir novo QR via connect
        console.log('[WHATSAPP] Fetching fresh QR via connect...');
        const connectRes = await fetch(`${EVOLUTION_API_URL}/instance/connect/${instanceName}`, {
          headers: { 'apikey': EVOLUTION_API_KEY }
        });
        const connectData = await connectRes.json();
        console.log(`${LOG_TAG} Connect Result:`, JSON.stringify(connectData, null, 2));

        qrBase64 = connectData.instance?.qrcode?.base64 || connectData.base64 || connectData.qrcode?.base64 || connectData.code;

        // RETRY Logic: Se vier count: 0, significa que a sessão QR ainda não subiu no servidor
        if (!qrBase64 && connectData.count === 0) {
          console.log('[WHATSAPP] QR session pending (count: 0), retrying in 3s...');
          await new Promise(r => setTimeout(r, 3000));
          const retryRes = await fetch(`${EVOLUTION_API_URL}/instance/connect/${instanceName}`, {
            headers: { 'apikey': EVOLUTION_API_KEY }
          });
          const retryData = await retryRes.json();
          console.log(`${LOG_TAG} Retry Result:`, JSON.stringify(retryData, null, 2));
          qrBase64 = retryData.instance?.qrcode?.base64 || retryData.base64 || retryData.qrcode?.base64 || retryData.code;
        }
      }

      if (qrBase64) {
        const finalQR = qrBase64.startsWith('data:image') ? qrBase64 : `data:image/png;base64,${qrBase64}`;
        setQrCodeData(finalQR);
        setShowQRCode(true);
        setWhatsappStatus('connecting');
        toast({ title: "QR Code Gerado!", description: "Escaneie agora no seu celular." });
      } else {
        console.error('[WHATSAPP] Failed to capture QR code in any field');
        toast({
          title: "Erro ao gerar QR",
          description: "A API não liberou o código. Se persistir, clique em 'Reiniciar'.",
          variant: "destructive"
        });
      }

      // Sincronizar com o banco
      await (supabase as any).from('whatsapp_connections').upsert({
        user_id: user.id,
        instance_name: instanceName,
        status: (qrBase64 ? 'connecting' : 'disconnected'),
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id, instance_name' });

    } catch (error: any) {
      console.error('[WHATSAPP] Fatal connection error:', error);
      toast({ title: "Erro na conexão", description: error.message, variant: "destructive" });
    } finally {
      setIsWhatsAppLoading(false);
    }
  };

  const handleWhatsAppCheckStatus = async () => {
    setIsWhatsAppLoading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const instanceName = `user${user.id.substring(0, 8)}`.replace(/[^a-zA-Z0-9]/g, '');
      console.log('[WHATSAPP] Checking status for instance:', instanceName);

      const response = await fetch(`${EVOLUTION_API_URL}/instance/connectionState/${instanceName}`, {
        headers: { 'apikey': EVOLUTION_API_KEY }
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error('[WHATSAPP] Status check failed:', response.status, errorText);
        throw new Error(`Falha ao verificar status (${response.status})`);
      }

      const data = await response.json();
      const status = data.instance?.state || data.state;
      console.log('[WHATSAPP] Current state:', status);

      if (status === 'open') {
        setWhatsappStatus('connected');
        toast({ title: "WhatsApp Conectado!", description: "Sua instância está ativa e pronta." });

        // Sync to database
        await (supabase as any).from('whatsapp_connections').upsert({
          user_id: user.id,
          instance_name: instanceName,
          status: 'connected',
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id, instance_name' });
      } else {
        toast({ title: "Ainda não conectado", description: "Certifique-se de ter escaneado o QR Code no Gerenciador." });
      }

      refreshWhatsAppStatus();
    } catch (err: any) {
      console.error('[WHATSAPP] Error checking status:', err);
      toast({ title: "Erro ao verificar status", description: err.message, variant: "destructive" });
    } finally {
      setIsWhatsAppLoading(false);
    }
  };

  const handleWhatsAppPairingCode = async () => {
    if (!phoneNumber) return;
    setIsWhatsAppLoading(true);
    setPairingCode(null);

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const instanceName = `user${user.id.substring(0, 8)}`.replace(/[^a-zA-Z0-9]/g, '');

      // 1. Garantir que a instância existe
      await fetch(`${EVOLUTION_API_URL}/instance/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': EVOLUTION_API_KEY },
        body: JSON.stringify({ instanceName, qrcode: true, integration: 'WHATSAPP-BAILEYS' })
      });

      // 2. Solicitar código de pareamento
      const cleanNumber = phoneNumber.replace(/\D/g, '');
      console.log('[WHATSAPP] Requesting Pairing Code for:', cleanNumber);

      const response = await fetch(`${EVOLUTION_API_URL}/instance/connect/pairing-code/${instanceName}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'apikey': EVOLUTION_API_KEY },
        body: JSON.stringify({ number: cleanNumber, integration: 'WHATSAPP-BAILEYS' })
      });

      const data = await response.json();
      console.log('[WHATSAPP v2.2-FIX] Pairing Code Result:', response.status, JSON.stringify(data, null, 2));

      if (data.code || data.pairingCode) {
        setPairingCode(data.code || data.pairingCode);
        setWhatsappStatus('connecting');
        toast({ title: "Código Gerado!", description: "Insira-o no seu WhatsApp." });
      } else {
        throw new Error(data.message || data.error || "Não foi possível gerar o código.");
      }

    } catch (error: any) {
      console.error('[WHATSAPP] Pairing error:', error);
      toast({ title: "Erro no Pareamento", description: error.message, variant: "destructive" });
    } finally {
      setIsWhatsAppLoading(false);
    }
  };

  const handleWhatsAppReset = async () => {
    setIsWhatsAppLoading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      const instanceName = `user${user.id.substring(0, 8)}`.replace(/[^a-zA-Z0-9]/g, '');

      await fetch(`${EVOLUTION_API_URL}/instance/delete/${instanceName}`, {
        method: 'DELETE',
        headers: { 'apikey': EVOLUTION_API_KEY }
      });

      setWhatsappStatus('disconnected');
      setWhatsappConnection(null);
      setQrCodeData(null);
      setPairingCode(null);
      setShowQRCode(false);

      toast({ title: "Instância Reiniciada" });
      await (supabase as any).from('whatsapp_connections').delete().eq('user_id', user.id);
    } catch (err: any) {
      toast({ title: "Erro ao reiniciar", description: err.message, variant: "destructive" });
    } finally {
      setIsWhatsAppLoading(false);
    }
  };

  const handleWhatsAppDisconnect = async () => {
    setIsWhatsAppLoading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      const instanceName = `user${user.id.substring(0, 8)}`.replace(/[^a-zA-Z0-9]/g, '');

      await fetch(`${EVOLUTION_API_URL}/instance/logout/${instanceName}`, {
        method: 'DELETE',
        headers: { 'apikey': EVOLUTION_API_KEY }
      });

      await (supabase as any).from('whatsapp_connections').delete().eq('user_id', user.id);

      setWhatsappStatus('disconnected');
      setWhatsappConnection(null);
      setQrCodeData(null);
      setShowQRCode(false);
      toast({ title: "WhatsApp Desconectado" });
    } catch (err: any) {
      toast({ title: "Erro ao desconectar", description: err.message, variant: "destructive" });
    } finally {
      setIsWhatsAppLoading(false);
    }
  };

  // ============= CHECK SESSION ON MOUNT =============
  // ============= GOOGLE FUNCTIONS =============
  const loadGoogleConnection = async () => {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      // Get workspace for this user
      const { data: workspace } = await (supabase as any)
        .from('workspaces')
        .select('id')
        .eq('owner_id', user.id)
        .maybeSingle();

      if (!workspace) return;

      const { data: connection } = await (supabase as any)
        .from('google_connections')
        .select('*')
        .eq('workspace_id', workspace.id)
        .eq('status', 'connected')
        .maybeSingle();

      if (connection) {
        setGoogleConnection(connection);
        setGoogleStatus('connected');
      } else {
        setGoogleConnection(null);
        setGoogleStatus('disconnected');
      }
    } catch (err) {
      console.error('[GOOGLE] Error loading connection:', err);
    }
  };

  const handleGoogleConnect = async () => {
    setIsGoogleLoading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        toast({ title: "Erro", description: "Usuário não autenticado.", variant: "destructive" });
        return;
      }

      const { data: workspace } = await (supabase as any)
        .from('workspaces')
        .select('id')
        .eq('owner_id', user.id)
        .maybeSingle();

      if (!workspace) {
        toast({ title: "Erro", description: "Workspace não encontrado.", variant: "destructive" });
        return;
      }

      const authUrl = GoogleIntegrationService.getAuthUrl(workspace.id, user.id);
      window.location.href = authUrl;
    } catch (err: any) {
      console.error('[GOOGLE] Connect error:', err);
      toast({ title: "Erro", description: err.message, variant: "destructive" });
    } finally {
      setIsGoogleLoading(false);
    }
  };

  const handleGoogleDisconnect = async () => {
    setIsGoogleLoading(true);
    try {
      if (googleConnection?.id) {
        await (supabase as any)
          .from('google_connections')
          .update({ status: 'disconnected' })
          .eq('id', googleConnection.id);
      }

      setGoogleConnection(null);
      setGoogleStatus('disconnected');
      toast({ title: "Google Desconectado", description: "A conexão com o Google foi removida." });
    } catch (err: any) {
      console.error('[GOOGLE] Disconnect error:', err);
      toast({ title: "Erro ao desconectar", description: err.message, variant: "destructive" });
    } finally {
      setIsGoogleLoading(false);
    }
  };

  useEffect(() => {
    const checkSession = async () => {
      console.log('🚀 [MOUNT] Componente montado - Verificando sessão');
      refreshWhatsAppStatus();

      // Check for URL params (success/error from fb-oauth-callback)
      const urlParams = new URLSearchParams(window.location.search);
      const successMessage = urlParams.get('success');
      const errorMessage = urlParams.get('error');

      // GOOGLE CALLBACK HANDLING
      const googleStatus = urlParams.get('google');
      const googleName = urlParams.get('name');
      if (googleStatus === 'success') {
        toast({ title: "✅ Google Conectado!", description: `Conta ${googleName ? decodeURIComponent(googleName) : ''} vinculada com sucesso.` });
        window.history.replaceState(null, '', window.location.pathname);
        loadGoogleConnection();
      }

      // SHOPIFY CALLBACK HANDLING
      const shopifyStatusParam = urlParams.get('shopify');
      const shopifyShop = urlParams.get('shop');
      if (shopifyStatusParam === 'success' && shopifyShop) {
        toast({ title: t('connections.shopify.success_title', "✅ Shopify connected!"), description: t('connections.shopify.success_desc', { shop: shopifyShop, defaultValue: `Store ${shopifyShop} linked successfully.` }) });
        window.history.replaceState(null, '', window.location.pathname);
      } else if (shopifyStatusParam === 'error') {
        const shopifyMessage = urlParams.get('message') || t('common.unknown_error', 'Unknown error');
        toast({ title: t('connections.shopify.error_title', "❌ Shopify Error"), description: shopifyMessage, variant: "destructive" });
        window.history.replaceState(null, '', window.location.pathname);
      }

      if (successMessage) {
        toast({ title: t('common.success', "✅ Success"), description: decodeURIComponent(successMessage) });
      }
      if (errorMessage) {
        toast({ title: t('common.error', "❌ Error"), description: decodeURIComponent(errorMessage), variant: "destructive" });
        window.history.replaceState(null, '', window.location.pathname);
      }

      // Check existing session
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user) {
        setUserEmail(session.user.email || null);
        console.log('✅ [SESSION] Usuário logado:', session.user.email);

        // Load Shopify config for selected account
        if (selectedAccountId) {
          const supabaseAny = supabase as any;
          const { data: shopifyData } = await supabaseAny
            .from('shopify_configs')
            .select('*')
            .eq('ad_account_id', selectedAccountId)
            .eq('is_active', true)
            .maybeSingle();
          setShopifyConfig(shopifyData);
        }

        if (successMessage) {
          window.history.replaceState(null, '', window.location.pathname);
        }
      }
    };

    checkSession();
    loadGoogleConnection();
  }, [selectedAccountId]);

  // ============= SHOPIFY FUNCTIONS =============
  const handleShopifyConnect = () => {
    if (!shopifyDomain.trim()) {
      toast({ title: t('common.error', 'Error'), description: t('connections.shopify.enter_domain', "Enter your Shopify store domain"), variant: "destructive" });
      return;
    }

    setIsShopifyLoading(true);

    // Normalize domain
    let domain = shopifyDomain.trim().toLowerCase();
    if (!domain.includes('.myshopify.com')) {
      domain = `${domain}.myshopify.com`;
    }
    domain = domain.replace(/^https?:\/\//, '');

    // Redirect to Shopify OAuth start
    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
    const authUrl = `${supabaseUrl}/functions/v1/shopify-auth-start?shop=${encodeURIComponent(domain)}&adAccountId=${encodeURIComponent(selectedAccountId || 'default')}`;

    window.location.href = authUrl;
  };

  const handleShopifyDisconnect = async () => {
    if (!shopifyConfig?.id) return;

    setIsShopifyLoading(true);
    try {
      const supabaseAny = supabase as any;
      await supabaseAny.from('shopify_configs').update({ is_active: false }).eq('id', shopifyConfig.id);
      setShopifyConfig(null);
      toast({ title: t('connections.shopify.disconnected', "Shopify disconnected") });
    } catch (err: any) {
      toast({ title: t('common.error', "Error"), description: err.message, variant: "destructive" });
    } finally {
      setIsShopifyLoading(false);
    }
  };

  const handleShopifySync = async () => {
    if (!shopifyConfig?.ad_account_id) return;

    setIsShopifyLoading(true);
    try {
      const { data, error } = await supabase.functions.invoke('sync-shopify-orders', {
        body: { adAccountId: shopifyConfig.ad_account_id }
      });
      if (error) throw error;
      toast({
        title: t('connections.shopify.sync_success', "✅ Sync completed"),
        description: t('connections.shopify.sync_desc', { count: data.totalOrders, defaultValue: `${data.totalOrders} orders synced` })
      });
    } catch (err: any) {
      toast({ title: t('connections.shopify.sync_error', "Error syncing"), description: err.message, variant: "destructive" });
    } finally {
      setIsShopifyLoading(false);
    }
  };

  // DEFAULT RENDER (DASHBOARD)
  return (
    <div className={cn("w-full h-full space-y-8 animate-in fade-in duration-500", !embedded && "p-4 md:p-8")}>
      {!embedded && (
        <div className="space-y-1">
          <h1 className="text-3xl font-bold tracking-tight text-foreground">{t('connections.title', 'Integrations')}</h1>
          <p className="text-muted-foreground text-lg">
            {t('connections.subtitle', 'Connect your ad accounts and other platforms for a complete view.')}
            {userEmail && <span className="ml-1 text-foreground/80">({userEmail})</span>}
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-6 items-stretch">
        {/* Facebook Integration */}
        <div className="h-full">
          <FBProfilesSection />
        </div>

        {/* WhatsApp Integration Card - Replacement for Google Ads */}
        <div>
          <IntegrationCard
            icon={<MessageCircle className="h-7 w-7 text-emerald-600" />}
            title="WhatsApp"
            description={t('connections.whatsapp.connect_prompt', 'Conecte seu WhatsApp para centralizar suas conversas.')}
            status={whatsappStatus === 'connected' ? "connected" : "disconnected"}
            isLoading={isWhatsAppLoading}
            onConnect={handleWhatsAppConnect}
            onDisconnect={handleWhatsAppDisconnect}
            className="h-full border-border/50"
            actionLabel={t('common.connect', 'Conectar')}
          >
            <div className="space-y-4">
              {whatsappStatus !== 'connected' ? (
                <div className="space-y-4">
                  {/* Method Selector */}
                  <div className="flex gap-1 p-1 bg-muted rounded-lg">
                    <Button
                      variant={connectionMethod === 'qrcode' ? "secondary" : "ghost"}
                      size="sm"
                      className="flex-1 text-xs h-8"
                      onClick={() => {
                        setConnectionMethod('qrcode');
                        setShowQRCode(false);
                        setPairingCode(null);
                      }}
                    >
                      <QrCode className="w-3 h-3 mr-1.5" />
                      QR Code
                    </Button>
                    <Button
                      variant={connectionMethod === 'pairing' ? "secondary" : "ghost"}
                      size="sm"
                      className="flex-1 text-xs h-8"
                      onClick={() => {
                        setConnectionMethod('pairing');
                        setShowQRCode(false);
                        setPairingCode(null);
                      }}
                    >
                      <Phone className="w-3 h-3 mr-1.5" />
                      Código
                    </Button>
                  </div>

                  {connectionMethod === 'qrcode' ? (
                    <>
                      {!showQRCode && whatsappStatus === 'disconnected' ? (
                        <div className="text-center py-6 text-muted-foreground text-sm flex flex-col items-center gap-2">
                          <p className="text-xs">
                            {t('connections.whatsapp.ready_to_connect', 'Pronto para configurar sua integração via QR Code.')}
                          </p>
                          <Button
                            size="sm"
                            className="mt-2 w-full"
                            onClick={handleWhatsAppConnect}
                            disabled={isWhatsAppLoading}
                          >
                            {isWhatsAppLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                            Gerar QR Code
                          </Button>
                        </div>
                      ) : (
                        <div className="flex flex-col items-center gap-4 p-4 border-2 border-dashed rounded-xl bg-background/50">
                          {/* QR Code Image */}
                          <div className="relative p-2 bg-white rounded-lg">
                            {qrCodeData ? (
                              <img src={qrCodeData} alt="WhatsApp QR Code" className="w-48 h-48" />
                            ) : (
                              <div className="w-48 h-48 flex items-center justify-center">
                                <QrCode className="w-32 h-32 text-slate-300" />
                              </div>
                            )}
                            {isWhatsAppLoading && (
                              <div className="absolute inset-0 flex items-center justify-center bg-white/60 rounded-lg">
                                <RefreshCw className="w-8 h-8 text-primary animate-spin" />
                              </div>
                            )}
                          </div>

                          {/* Status text */}
                          <div className="text-center space-y-1">
                            {qrCodeData ? (
                              <>
                                <p className="text-xs font-bold uppercase tracking-wider text-emerald-600">Escaneie o QR Code</p>
                                <p className="text-[10px] text-muted-foreground">Abra o WhatsApp no celular → Menu → Aparelhos Conectados → Conectar</p>
                              </>
                            ) : (
                              <>
                                <p className="text-xs font-bold uppercase tracking-wider text-amber-500">Gerando QR Code...</p>
                                <p className="text-[10px] text-muted-foreground">Aguarde, o código está sendo gerado pelo servidor</p>
                              </>
                            )}
                          </div>

                          {/* Action buttons */}
                          <div className="flex flex-col w-full gap-2">
                            <Button
                              size="sm"
                              className="w-full bg-emerald-600 hover:bg-emerald-700 text-white"
                              onClick={handleWhatsAppCheckStatus}
                              disabled={isWhatsAppLoading}
                            >
                              {isWhatsAppLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                              Verificar Conexão
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="w-full text-xs"
                              onClick={handleWhatsAppConnect}
                              disabled={isWhatsAppLoading}
                            >
                              <QrCode className="mr-2 h-3 w-3" />
                              Gerar Novo QR Code
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="w-full text-xs text-red-500 hover:text-red-600"
                              onClick={handleWhatsAppReset}
                              disabled={isWhatsAppLoading}
                            >
                              Cancelar e Reiniciar
                            </Button>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between px-1">
                        <p className="text-[10px] font-medium uppercase text-muted-foreground">Método: Código de Pareamento</p>
                        <button
                          onClick={handleWhatsAppReset}
                          disabled={isWhatsAppLoading}
                          className="text-[10px] text-red-500 hover:text-red-600 flex items-center gap-1 transition-colors"
                        >
                          <RefreshCw className={`w-2.5 h-2.5 ${isWhatsAppLoading ? 'animate-spin' : ''}`} />
                          Reiniciar Instância
                        </button>
                      </div>
                      {!pairingCode ? (
                        <div className="space-y-3">
                          <div className="space-y-1.5">
                            <label className="text-[10px] font-medium uppercase text-muted-foreground ml-1">Número do WhatsApp (com 55 + DDD)</label>
                            <Input
                              placeholder="Ex: 5511999999999"
                              value={phoneNumber}
                              onChange={(e) => setPhoneNumber(e.target.value)}
                              className="h-10 text-sm"
                            />
                          </div>
                          <Button
                            className="w-full"
                            onClick={handleWhatsAppPairingCode}
                            disabled={isWhatsAppLoading || !phoneNumber}
                          >
                            {isWhatsAppLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                            Gerar Código de Pareamento
                          </Button>
                        </div>
                      ) : (
                        <div className="flex flex-col items-center gap-4 p-6 border-2 border-dashed rounded-xl bg-background/50">
                          <div className="text-center space-y-2">
                            <p className="text-xs font-bold uppercase tracking-wider">Seu Código de Pareamento</p>
                            <div className="bg-primary/10 text-primary text-3xl font-mono font-bold tracking-[0.5em] py-4 px-6 rounded-lg border border-primary/20">
                              {pairingCode}
                            </div>
                          </div>
                          <div className="text-center space-y-1">
                            <p className="text-[10px] text-muted-foreground leading-relaxed px-4">
                              No WhatsApp do celular: <b>Aparelhos Conectados</b> &gt; <b>Conectar com número de telefone</b>
                            </p>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            className="w-full text-xs"
                            onClick={() => setPairingCode(null)}
                          >
                            Tentar outro número
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="p-4 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-emerald-500 flex items-center justify-center shrink-0">
                      <CheckCircle2 className="w-5 h-5 text-white" />
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold text-sm text-emerald-700 dark:text-emerald-400 truncate">
                        {whatsappConnection?.phone_number || "Conectado"}
                      </p>
                      <p className="text-[10px] text-muted-foreground">
                        Status: Logado e ativo
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 pt-2 border-t border-emerald-500/20">
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1 text-xs border-emerald-500/30 text-emerald-600 hover:bg-emerald-500/10"
                      onClick={() => window.location.href = '/whatsapp'}
                    >
                      <MessageCircle className="w-3.5 h-3.5 mr-1.5" />
                      Ver Conversas
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </IntegrationCard>
        </div>

        {/* Google Workspace Integration Card */}
        <div>
          <IntegrationCard
            icon={<Calendar className="h-7 w-7 text-blue-500" />}
            title="Google Workspace"
            description="Conecte Google Drive e Agenda para gerenciar arquivos e reuniões dos clientes."
            status={googleStatus === 'connected' ? "connected" : "disconnected"}
            isLoading={isGoogleLoading}
            onConnect={handleGoogleConnect}
            onDisconnect={handleGoogleDisconnect}
            className="h-full border-border/50"
            actionLabel="Conectar Google"
          >
            <div className="space-y-4">
              {googleStatus !== 'connected' ? (
                <div className="space-y-4">
                  <div className="text-center py-6 text-muted-foreground text-sm flex flex-col items-center gap-3">
                    <div className="flex items-center gap-4">
                      <div className="flex flex-col items-center gap-1">
                        <HardDrive className="w-5 h-5 text-blue-400" />
                        <span className="text-[10px]">Drive</span>
                      </div>
                      <div className="flex flex-col items-center gap-1">
                        <Calendar className="w-5 h-5 text-green-400" />
                        <span className="text-[10px]">Agenda</span>
                      </div>
                      <div className="flex flex-col items-center gap-1">
                        <Video className="w-5 h-5 text-red-400" />
                        <span className="text-[10px]">Meet</span>
                      </div>
                    </div>
                    <p className="text-xs">
                      Faça login com sua conta Google para acessar Drive, Agenda e reuniões com Meet.
                    </p>
                    <Button
                      size="sm"
                      className="mt-2 w-full bg-blue-600 hover:bg-blue-700 text-white"
                      onClick={handleGoogleConnect}
                      disabled={isGoogleLoading}
                    >
                      {isGoogleLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      <svg className="mr-2 h-4 w-4" viewBox="0 0 24 24">
                        <path fill="currentColor" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" />
                        <path fill="currentColor" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                        <path fill="currentColor" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
                        <path fill="currentColor" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
                      </svg>
                      Entrar com Google
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="p-4 rounded-lg bg-blue-500/10 border border-blue-500/30 space-y-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-blue-500 flex items-center justify-center shrink-0 overflow-hidden">
                      {googleConnection?.google_picture ? (
                        <img src={googleConnection.google_picture} className="w-10 h-10 rounded-full object-cover" alt="" referrerPolicy="no-referrer" />
                      ) : (
                        <CheckCircle2 className="w-5 h-5 text-white" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold text-sm text-blue-700 dark:text-blue-400 truncate">
                        {googleConnection?.google_name || googleConnection?.google_email || "Conectado"}
                      </p>
                      <p className="text-[10px] text-muted-foreground truncate">
                        {googleConnection?.google_email}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 pt-2 border-t border-blue-500/20">
                    <div className="flex-1 flex items-center gap-1 text-[10px] text-muted-foreground">
                      <HardDrive className="w-3 h-3" /> Drive
                      <span className="mx-1">•</span>
                      <Calendar className="w-3 h-3" /> Agenda
                      <span className="mx-1">•</span>
                      <Video className="w-3 h-3" /> Meet
                    </div>
                  </div>
                </div>
              )}
            </div>
          </IntegrationCard>
        </div>

      </div>
    </div>
  );
};

export default Connections;
