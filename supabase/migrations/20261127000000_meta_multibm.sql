-- Meta multi-BM: perfis do Facebook por workspace, contas de anúncio por perfil
-- e loja ligada a contas de qualquer BM (agency_clients.selected_ad_accounts).
--
-- Fecha também as falhas de segurança achadas em 26/11/2026 e na revisão de 27/11:
--   1. fb_connections: cliente do portal lia access_token; qualquer logado
--      gravava conexão (policy "user_id = auth.uid() OR user_id IS NULL").
--   2. ad_accounts: guardava token e aceitava escrita do navegador.
--   3. client_daily_metrics: "Access for authenticated" liberava leitura e
--      escrita de todas as lojas para qualquer logado.
--   4. agency_clients: staff alterava loja de outro workspace; selected_ad_accounts
--      gravável pelo navegador (inclusive por perfil 'restricted').
--   5. campaigns/insights: SELECT USING (true) para qualquer logado (o sync novo
--      passa a preencher essas tabelas com o gasto de todas as lojas).
--   6. 11 views do public rodando como dono, com anon/authenticated podendo ler
--      e ESCREVER (v_agency_clients_visible grava selected_ad_accounts de qualquer
--      loja; dw_v_meta_vs_shopify_daily mostra gasto Meta de todas as lojas).
--   7. public._get_internal_secret() / get_lever_mcp_internal_secret(): SECURITY
--      DEFINER com EXECUTE padrão para PUBLIC = qualquer um lia o segredo interno
--      do MCP (lever_mcp_internal_secret) pela API.
--   8. is_agency_member não checa status nem vínculo com loja: as policies desta
--      migration usam is_active_agency_member (mesma regra do requireAgency das edges).
--   9. team_members: ex-cliente do portal convertido em operador se ativava sozinho.
--  10. team_members: qualquer operador ativo trocava o próprio cargo para admin
--      pela API (o trigger liberava tudo para a equipe ativa; INSERT sem trava).
--
-- Estado lido em produção em 26/11: fb_connections, ad_accounts, campaigns e
-- client_daily_metrics com 0 linhas. Mesmo assim o bloco 0 confere e aborta com
-- mensagem clara se algo não bater, em vez de quebrar no meio.
-- Tudo é idempotente (IF EXISTS / IF NOT EXISTS / checagem em pg_catalog).
-- O bloco 1 guarda o estado real de policies, grants e funções em
-- meta_multibm_bkp (schema fora da API) para o ROLLBACK no fim do arquivo.
--
-- Escrita em fb_connections, ad_accounts, client_daily_metrics, campaigns,
-- insights e agency_clients.selected_ad_accounts passa a ser só pelo backend
-- (service_role). As edges resolvem o token por conta em _shared/meta.ts.

-- ─────────────────────────── 0. pré-condições ───────────────────────────
do $$
declare
  v_n integer;
  v_jobs text;
begin
  -- A policy restritiva de agency_clients usa o workspace da loja. Loja sem
  -- workspace ficaria impossível de editar pela agência.
  select count(*) into v_n from public.agency_clients where workspace_id is null;
  if v_n > 0 then
    raise exception 'Migration meta_multibm abortada: % loja(s) em agency_clients sem workspace_id. Preencha antes de aplicar.', v_n;
  end if;

  -- ad_accounts vira (workspace_id, account_id 'act_<n>') único e obrigatório.
  select count(*) into v_n from public.ad_accounts
  where workspace_id is null or account_id is null or account_id !~ '^act_[0-9]+$';
  if v_n > 0 then
    raise exception 'Migration meta_multibm abortada: % linha(s) em ad_accounts sem workspace_id ou com account_id fora do formato act_<n>. Corrija ou apague (as contas são redescobertas pelo refresh do perfil).', v_n;
  end if;
  select count(*) into v_n from (
    select 1 from public.ad_accounts group by workspace_id, account_id having count(*) > 1
  ) d;
  if v_n > 0 then
    raise exception 'Migration meta_multibm abortada: % conta(s) repetida(s) no mesmo workspace em ad_accounts. Remova as duplicatas antes de aplicar.', v_n;
  end if;

  -- Mesmo perfil do Facebook duas vezes no workspace quebra a unique nova.
  select count(*) into v_n from (
    select 1 from public.fb_connections
    where fb_user_id is not null
    group by workspace_id, fb_user_id having count(*) > 1
  ) d;
  if v_n > 0 then
    raise exception 'Migration meta_multibm abortada: % perfil(is) do Facebook repetido(s) no mesmo workspace em fb_connections. Deixe uma linha por perfil antes de aplicar.', v_n;
  end if;

  -- As edges de sync passam a exigir chamada autenticada. Cron sem o segredo
  -- interno levaria 401 em silêncio (dw_orders/dw_customers parariam). Atualize o
  -- job ANTES (o header a mais não afeta a versão atual das funções), ex.:
  --   headers := jsonb_build_object('Content-Type','application/json',
  --                                 'X-Internal-Auth', public._get_internal_secret())
  if to_regclass('cron.job') is not null then
    execute $q$
      select string_agg(jobname, ', ')
      from cron.job
      where (command ilike '%dw-daily-sync%' or command ilike '%sync-meta-campaigns%')
        and command not ilike '%x-internal-auth%'
        and command not ilike '%service_role%'
    $q$ into v_jobs;
    if v_jobs is not null then
      raise exception 'Migration meta_multibm abortada: o(s) job(s) de cron % chama(m) dw-daily-sync/sync-meta-campaigns sem autenticação interna. Adicione o header X-Internal-Auth com public._get_internal_secret() e aplique de novo.', v_jobs;
    end if;
  end if;

  -- Só aviso: linhas que o front trata como cliente mas is_agency_member trata
  -- como agência. Com is_active_agency_member elas deixam de ter acesso de agência.
  select count(*) into v_n from public.team_members
  where (user_type is null or user_type = 'agency')
    and (linked_client_id is not null or lower(coalesce(role, '')) in ('client', 'cliente'));
  if v_n > 0 then
    raise notice 'meta_multibm: % linha(s) em team_members com cara de cliente (vínculo com loja ou cargo client) e user_type agency/nulo. Confira e marque user_type = ''client''.', v_n;
  end if;
  -- Só aviso: provável ex-cliente convertido em operador pelo desvínculo antigo.
  select count(*) into v_n from public.team_members tm
  where tm.user_type = 'agency' and tm.status = 'invited' and tm.joined_at is not null
    and exists (select 1 from public.agency_clients ac where lower(ac.portal_email) = lower(tm.email));
  if v_n > 0 then
    raise notice 'meta_multibm: % linha(s) em team_members convidadas, já ativadas antes e com e-mail de portal de loja (provável ex-cliente convertido). Revise e apague.', v_n;
  end if;
end $$;

-- ─────────────────────── 1. retrato para o rollback ───────────────────────
-- Guarda o estado REAL (não o do repo) uma única vez: reaplicar não sobrescreve.
-- Schema fora da API (o PostgREST só expõe public) e sem acesso para anon/authenticated.
-- Tokens NÃO são copiados.
create schema if not exists meta_multibm_bkp;
revoke all on schema meta_multibm_bkp from public, anon, authenticated;

do $$
declare
  v_tabelas text[] := array['fb_connections', 'ad_accounts', 'client_daily_metrics', 'agency_clients', 'campaigns', 'insights'];
  v_views text[] := array[
    'v_agency_clients_visible', 'v_demand_requests_triaged', 'v_reviews_summary',
    'dw_v_sku_velocity', 'dw_v_geo_team_heatmap', 'dw_v_customer_rfm',
    'dw_v_cross_store_customers', 'dw_v_catalog_gap', 'dw_v_product_replication_gap',
    'dw_v_meta_vs_shopify_daily', 'dw_v_top_ads_30d'
  ];
begin
  if to_regclass('meta_multibm_bkp.politicas') is null then
    create table meta_multibm_bkp.politicas as
      select tablename::text, policyname::text, permissive::text, roles::text[] as roles, cmd::text, qual, with_check
      from pg_policies
      where schemaname = 'public' and tablename = any (v_tabelas);
  end if;

  if to_regclass('meta_multibm_bkp.grants_tabela') is null then
    create table meta_multibm_bkp.grants_tabela as
      select table_name::text, grantee::text, privilege_type::text
      from information_schema.role_table_grants
      where table_schema = 'public'
        and table_name = any (v_tabelas || v_views)
        and grantee in ('anon', 'authenticated', 'PUBLIC');
  end if;

  if to_regclass('meta_multibm_bkp.grants_coluna') is null then
    create table meta_multibm_bkp.grants_coluna as
      select table_name::text, column_name::text, grantee::text, privilege_type::text
      from information_schema.column_privileges
      where table_schema = 'public'
        and table_name = any (v_tabelas)
        and grantee in ('anon', 'authenticated', 'PUBLIC');
  end if;

  if to_regclass('meta_multibm_bkp.opcoes_view') is null then
    create table meta_multibm_bkp.opcoes_view as
      select c.relname::text as view_name, c.reloptions
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = any (v_views);
  end if;

  if to_regclass('meta_multibm_bkp.funcoes') is null then
    create table meta_multibm_bkp.funcoes as
      select p.oid::regprocedure::text as assinatura, p.proacl::text as acl,
             case when p.proname = 'team_members_guard_self_update' then pg_get_functiondef(p.oid) end as definicao
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('_get_internal_secret', 'get_lever_mcp_internal_secret', 'team_members_guard_self_update');
  end if;

  if to_regclass('meta_multibm_bkp.restricoes') is null then
    create table meta_multibm_bkp.restricoes as
      select conrelid::regclass::text as tabela, conname::text, pg_get_constraintdef(oid) as definicao
      from pg_constraint
      where conrelid in ('public.fb_connections'::regclass, 'public.ad_accounts'::regclass)
        and contype = 'f';
  end if;

  if to_regclass('meta_multibm_bkp.colunas') is null then
    create table meta_multibm_bkp.colunas as
      select table_name::text, column_name::text, column_default, is_nullable::text
      from information_schema.columns
      where table_schema = 'public' and table_name in ('ad_accounts', 'fb_connections');
  end if;

  if to_regclass('meta_multibm_bkp.rls') is null then
    create table meta_multibm_bkp.rls as
      select c.relname::text as tabela, c.relrowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = any (v_tabelas);
  end if;
end $$;

-- ─────────────────────────── 2. funções de acesso ───────────────────────────
-- Agência ATIVA do workspace: dono, ou team_member com status 'active',
-- user_type null/'agency', sem vínculo com loja e com cargo que não seja de cliente.
-- Mesma regra de agencyRoles em supabase/functions/_shared/meta.ts.
-- is_agency_member não muda (briefings, team_members etc. dependem dela).
create or replace function public.is_active_agency_member(ws uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select ws is not null and (
    exists (select 1 from public.workspaces w where w.id = ws and w.owner_id = auth.uid())
    or exists (
      select 1 from public.team_members tm
      where tm.workspace_id = ws
        and tm.user_id = auth.uid()
        and tm.status = 'active'
        and (tm.user_type is null or tm.user_type = 'agency')
        and tm.linked_client_id is null
        and lower(coalesce(tm.role, '')) not in ('client', 'cliente')
    )
  );
$$;

revoke all on function public.is_active_agency_member(uuid) from public, anon;
grant execute on function public.is_active_agency_member(uuid) to authenticated, service_role;

-- Quem pode ver dados de uma conta de anúncio ('act_<n>'): agência ativa do
-- workspace que tem a conta registrada, ou agência/cliente do portal de uma loja
-- que usa a conta (selected_ad_accounts).
create or replace function public.can_read_meta_account(p_account text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p_account is not null and (
    exists (
      select 1 from public.ad_accounts aa
      where aa.account_id = p_account and public.is_active_agency_member(aa.workspace_id)
    )
    or exists (
      select 1 from public.agency_clients ac
      where p_account = any (ac.selected_ad_accounts)
        and (
          public.is_active_agency_member(ac.workspace_id)
          or exists (
            select 1 from public.team_members tm
            where tm.user_id = auth.uid()
              and tm.linked_client_id = ac.id
              and tm.status = 'active'
          )
        )
    )
  );
$$;

revoke all on function public.can_read_meta_account(text) from public, anon;
grant execute on function public.can_read_meta_account(text) to authenticated, service_role;

-- ─────────────────────────── 3. fb_connections ───────────────────────────
-- Um perfil do Facebook por (workspace, fb_user_id). Token nunca sai do servidor.

-- Linhas do fluxo antigo (sem fb_user_id) não casam com o upsert do callback novo
-- e não seriam mais atualizáveis com o CHECK abaixo: viram desconectadas, sem
-- token e sem padrão. Para usar o perfil, reconecte (cria a linha certa).
update public.fb_connections
set status = 'disconnected', access_token = null, is_patriarch = false
where fb_user_id is null
  and (status is distinct from 'disconnected' or access_token is not null or is_patriarch);

-- No máximo um padrão por workspace: fica o mais recente.
update public.fb_connections f
set is_patriarch = false
where f.is_patriarch
  and f.id <> (
    select f2.id from public.fb_connections f2
    where f2.workspace_id is not distinct from f.workspace_id and f2.is_patriarch
    order by f2.created_at desc nulls last, f2.id
    limit 1
  );

-- fb_user_id obrigatório para todo perfil que não esteja desconectado. Validado
-- (sem NOT VALID): o update acima já tirou o legado do caminho.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'fb_connections_fb_user_id_obrigatorio'
      and conrelid = 'public.fb_connections'::regclass
  ) then
    alter table public.fb_connections
      add constraint fb_connections_fb_user_id_obrigatorio
      -- coalesce: status nulo não pode passar (CHECK com resultado nulo é aceito).
      check (coalesce(status, '') = 'disconnected' or fb_user_id is not null);
  end if;
end $$;

-- Mesmo perfil não duplica no workspace (o callback faz upsert por esta chave).
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'fb_connections_workspace_fb_user_key'
      and conrelid = 'public.fb_connections'::regclass
  ) then
    alter table public.fb_connections
      add constraint fb_connections_workspace_fb_user_key
      unique (workspace_id, fb_user_id);
  end if;
end $$;

create unique index if not exists fb_connections_um_padrao_por_workspace
  on public.fb_connections (workspace_id)
  where is_patriarch;

-- O perfil é do workspace; user_id é só quem conectou. Apagar o login dessa
-- pessoa não pode apagar o perfil (e soltar as contas de todas as lojas).
do $$
declare
  r record;
begin
  for r in
    select c.conname
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.fb_connections'::regclass
      and c.contype = 'f'
      and c.confrelid = 'auth.users'::regclass
      and a.attname = 'user_id'
      and c.confdeltype <> 'n'
  loop
    execute format('alter table public.fb_connections drop constraint %I', r.conname);
  end loop;
  if not exists (
    select 1 from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.fb_connections'::regclass
      and c.contype = 'f' and c.confrelid = 'auth.users'::regclass and a.attname = 'user_id'
  ) then
    alter table public.fb_connections
      add constraint fb_connections_user_id_fkey
      foreign key (user_id) references auth.users(id) on delete set null;
  end if;
end $$;

alter table public.fb_connections enable row level security;

-- Remove TODAS as policies atuais (as de produção divergem das migrations do
-- repo; o retrato do bloco 1 guarda as originais) e recria só a leitura da agência.
do $$
declare
  r record;
begin
  for r in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'fb_connections'
  loop
    execute format('drop policy if exists %I on public.fb_connections', r.policyname);
  end loop;
end $$;

create policy fb_connections_agencia_le
  on public.fb_connections
  for select
  to authenticated
  using (public.is_active_agency_member(workspace_id));

-- REVOKE no nível da tabela também revoga os grants de coluna existentes.
revoke all on table public.fb_connections from anon, authenticated;
grant select (id, workspace_id, name, profile_name, status, expires_at, is_patriarch, created_at, fb_user_id)
  on public.fb_connections to authenticated;
grant all on table public.fb_connections to service_role;

-- ─────────────────────── 4. state do OAuth (uso único) ───────────────────────
-- O meta-oauth-start grava o nonce; o fb-oauth-callback o consome com
-- DELETE ... RETURNING. Só service_role (sem policy, sem grant para o navegador).
create table if not exists public.meta_oauth_states (
  nonce text primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists meta_oauth_states_expires_at_idx on public.meta_oauth_states (expires_at);

alter table public.meta_oauth_states enable row level security;
revoke all on table public.meta_oauth_states from public, anon, authenticated;
grant all on table public.meta_oauth_states to service_role;

-- ─────────────────────────── 5. ad_accounts ───────────────────────────
-- Registro das contas que cada perfil enxerga. Uma linha por
-- (workspace_id, account_id 'act_<n>'); connection_id diz qual perfil usar.

alter table public.ad_accounts
  add column if not exists connection_id uuid references public.fb_connections(id) on delete set null,
  add column if not exists business_name text,
  add column if not exists account_status integer,
  add column if not exists last_seen_at timestamptz;

-- Token não fica mais na conta: vem sempre de fb_connections via connection_id.
alter table public.ad_accounts drop column if exists access_token;

-- id é uuid; o código antigo gravava 'act_..' em id. Garante o default.
alter table public.ad_accounts alter column id set default gen_random_uuid();

-- O bloco 0 já garantiu que não há linha sem estas chaves.
alter table public.ad_accounts alter column workspace_id set not null;
alter table public.ad_accounts alter column account_id set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'ad_accounts_workspace_account_key'
      and conrelid = 'public.ad_accounts'::regclass
  ) then
    alter table public.ad_accounts
      add constraint ad_accounts_workspace_account_key
      unique (workspace_id, account_id);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'ad_accounts_account_id_formato'
      and conrelid = 'public.ad_accounts'::regclass
  ) then
    alter table public.ad_accounts
      add constraint ad_accounts_account_id_formato
      check (account_id ~ '^act_[0-9]+$');
  end if;
end $$;

create index if not exists ad_accounts_connection_id_idx
  on public.ad_accounts (connection_id);

alter table public.ad_accounts enable row level security;

do $$
declare
  r record;
begin
  for r in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'ad_accounts'
  loop
    execute format('drop policy if exists %I on public.ad_accounts', r.policyname);
  end loop;
end $$;

-- Conta é do workspace, não de um usuário: user_id não tem mais uso no código
-- (grep em src e supabase/functions). Sem CASCADE: se algum objeto do banco
-- ainda depender dele, a migration inteira aborta em vez de quebrar calada.
alter table public.ad_accounts drop column if exists user_id;

-- Só leitura para a agência ativa do workspace. Sem policy de escrita: só service_role.
create policy ad_accounts_agencia_le
  on public.ad_accounts
  for select
  to authenticated
  using (public.is_active_agency_member(workspace_id));

revoke all on table public.ad_accounts from anon, authenticated;
grant select on table public.ad_accounts to authenticated;
grant all on table public.ad_accounts to service_role;

-- ─────────────────────── 6. client_daily_metrics ───────────────────────
-- Leitura: agência ativa do workspace da loja OU cliente do portal ligado à loja.
-- Escrita: só service_role (sync-meta-campaigns e meta-client-insights).

alter table public.client_daily_metrics enable row level security;

do $$
declare
  r record;
begin
  for r in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'client_daily_metrics'
  loop
    execute format('drop policy if exists %I on public.client_daily_metrics', r.policyname);
  end loop;
end $$;

create policy client_daily_metrics_loja_le
  on public.client_daily_metrics
  for select
  to authenticated
  using (
    public.is_active_agency_member((
      select ac.workspace_id from public.agency_clients ac
      where ac.id = client_daily_metrics.client_id
    ))
    or exists (
      select 1 from public.team_members tm
      where tm.user_id = auth.uid()
        and tm.linked_client_id = client_daily_metrics.client_id
        and tm.status = 'active'
    )
  );

revoke all on table public.client_daily_metrics from anon, authenticated;
grant select on table public.client_daily_metrics to authenticated;
grant all on table public.client_daily_metrics to service_role;

-- ─────────────────────── 7. campaigns e insights ───────────────────────
-- O sync grava aqui as campanhas e o gasto/receita de todas as contas de todas
-- as lojas. Leitura só de quem pode ver a conta (can_read_meta_account).
-- insights só é ligado à conta pela campanha (entity_type 'CAMPAIGN'); linhas de
-- outro tipo não têm como ser atribuídas a uma loja e ficam só para o backend.

alter table public.campaigns enable row level security;
alter table public.insights enable row level security;

do $$
declare
  r record;
begin
  for r in
    select tablename, policyname from pg_policies
    where schemaname = 'public' and tablename in ('campaigns', 'insights')
  loop
    execute format('drop policy if exists %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

create policy campaigns_conta_le
  on public.campaigns
  for select
  to authenticated
  using (public.can_read_meta_account(account_id));

create policy insights_conta_le
  on public.insights
  for select
  to authenticated
  using (
    entity_type = 'CAMPAIGN'
    and exists (
      select 1 from public.campaigns c
      where c.id = insights.entity_id
        and public.can_read_meta_account(c.account_id)
    )
  );

revoke all on table public.campaigns from anon, authenticated;
revoke all on table public.insights from anon, authenticated;
grant select on table public.campaigns to authenticated;
grant select on table public.insights to authenticated;
grant all on table public.campaigns to service_role;
grant all on table public.insights to service_role;

-- ─────────────────────────── 8. agency_clients ───────────────────────────
-- As policies de staff (insert/update/delete) exigem user_type='agency' mas
-- não checam o workspace da loja. Em vez de recriar policies cujo nome em
-- produção não é confiável, entram policies RESTRITIVAS: combinadas com AND às
-- permissivas existentes, toda escrita de authenticated passa a exigir também
-- ser agência ATIVA do mesmo workspace. Leitura (portal_view) não muda.
-- Colunas de token Shopify/CartPanda: fora de escopo desta migration.

-- Idempotente; sem RLS as policies restritivas não valeriam nada.
alter table public.agency_clients enable row level security;

drop policy if exists agency_clients_mesmo_workspace_insert on public.agency_clients;
create policy agency_clients_mesmo_workspace_insert
  on public.agency_clients
  as restrictive
  for insert
  to authenticated
  with check (public.is_active_agency_member(workspace_id));

drop policy if exists agency_clients_mesmo_workspace_update on public.agency_clients;
create policy agency_clients_mesmo_workspace_update
  on public.agency_clients
  as restrictive
  for update
  to authenticated
  using (public.is_active_agency_member(workspace_id))
  with check (public.is_active_agency_member(workspace_id));

drop policy if exists agency_clients_mesmo_workspace_delete on public.agency_clients;
create policy agency_clients_mesmo_workspace_delete
  on public.agency_clients
  as restrictive
  for delete
  to authenticated
  using (public.is_active_agency_member(workspace_id));

-- selected_ad_accounts só pelo backend (edge meta-client-accounts, que barra
-- perfil 'restricted' e confere cada conta no workspace). Trigger e não grant de
-- coluna: o REVOKE de uma coluna não vale quando há UPDATE na tabela inteira, e
-- o trigger também pega escrita feita através de view. current_user é o papel
-- do PostgREST (anon/authenticated) mesmo quando a escrita passa por view.
create or replace function public.agency_clients_guard_selected_ad_accounts()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' and coalesce(cardinality(new.selected_ad_accounts), 0) > 0 then
      raise exception 'contas de anúncio da loja só podem ser definidas pela tela de contas da loja'
        using errcode = '42501';
    end if;
    if tg_op = 'UPDATE' and new.selected_ad_accounts is distinct from old.selected_ad_accounts then
      raise exception 'contas de anúncio da loja só podem ser alteradas pela tela de contas da loja'
        using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.agency_clients_guard_selected_ad_accounts() from public, anon, authenticated;

drop trigger if exists agency_clients_guard_selected_ad_accounts on public.agency_clients;
create trigger agency_clients_guard_selected_ad_accounts
  before insert or update on public.agency_clients
  for each row execute function public.agency_clients_guard_selected_ad_accounts();

-- ─────────────────────── 9. views security definer ───────────────────────
-- Mesmo conteúdo da correção de 20/10 (NODE-Correcoes/2026-10-20-views), que não
-- tinha sido aplicada: anon/authenticated perdem acesso às 11 views e elas passam
-- a respeitar o RLS de quem consulta. O app não consulta nenhuma (grep em src e
-- supabase/functions: só aparecem em types.ts). View ausente é ignorada.
do $$
declare
  v text;
  views text[] := array[
    'v_agency_clients_visible', 'v_demand_requests_triaged', 'v_reviews_summary',
    'dw_v_sku_velocity', 'dw_v_geo_team_heatmap', 'dw_v_customer_rfm',
    'dw_v_cross_store_customers', 'dw_v_catalog_gap', 'dw_v_product_replication_gap',
    'dw_v_meta_vs_shopify_daily', 'dw_v_top_ads_30d'
  ];
begin
  foreach v in array views loop
    if to_regclass(format('public.%I', v)) is not null then
      execute format('revoke all on public.%I from public, anon, authenticated', v);
      execute format('alter view public.%I set (security_invoker = on)', v);
    end if;
  end loop;
end $$;

-- ─────────────────────── 10. segredo interno do MCP ───────────────────────
-- SECURITY DEFINER no public com o EXECUTE padrão de PUBLIC: qualquer um lia o
-- segredo pela API. Quem usa de verdade: triggers SECURITY DEFINER (rodam como o
-- dono), mcp-meta-proxy e mcp-shopify-proxy (service_role) e cron (postgres).
-- mcp_oauth_is_allowed continua aberto: o servidor tools/shopify-mcp chama com a
-- anon key (oauth/storage.ts); fechar quebraria o login do MCP.
do $$
declare
  f text;
begin
  foreach f in array array['public._get_internal_secret()', 'public.get_lever_mcp_internal_secret()'] loop
    if to_regprocedure(f) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', f);
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
end $$;

-- ─────────────────────── 11. team_members: autoativação ───────────────────────
-- Antes: quem não era da equipe só mexia em campos de autosserviço, mas (a) o
-- bypass usava is_agency_member, que não checa status, e (b) qualquer linha
-- 'invited' podia virar 'active'. O desvínculo antigo do portal convertia o
-- ex-cliente em operador 'invited' (com user_id e joined_at), que se ativava
-- sozinho. Agora:
--   - bypass só para agência ATIVA (is_active_agency_member);
--   - a pessoa só ativa a PRÓPRIA linha, e só convite nunca aceito (joined_at
--     vazio; o invite-team-member zera joined_at a cada convite novo);
--   - tentativa de reativação é ignorada em silêncio (não derruba o UPDATE em
--     lote do AcceptInvite, que mexe em todas as linhas do mesmo e-mail);
--   - cargo 'admin'/'owner' só é concedido, e linha com esse cargo só é alterada,
--     pelo dono do workspace ou por admin ativo, no UPDATE e no INSERT. Antes
--     qualquer operador ativo se promovia a admin pela API (as edges liberam
--     connect_token/disconnect da Meta pelo cargo de team_members).
create or replace function public.team_members_guard_self_update()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_ws uuid;
    v_admin boolean;
begin
    -- backend (service role / migrations) não tem auth.uid()
    if auth.uid() is null then
        return new;
    end if;

    if tg_op = 'INSERT' then
        v_ws := new.workspace_id;
    else
        v_ws := old.workspace_id;
    end if;
    -- dono do workspace ou linha ativa da agência com cargo admin/owner (estado de antes da escrita)
    v_admin := exists (select 1 from public.workspaces w where w.id = v_ws and w.owner_id = auth.uid())
        or exists (
            select 1 from public.team_members tm
            where tm.workspace_id = v_ws
              and tm.user_id = auth.uid()
              and tm.status = 'active'
              and (tm.user_type is null or tm.user_type = 'agency')
              and tm.linked_client_id is null
              and lower(btrim(coalesce(tm.role, ''))) in ('admin', 'owner')
        );

    if tg_op = 'INSERT' then
        if not v_admin and lower(btrim(coalesce(new.role, ''))) in ('admin', 'owner') then
            raise exception 'só o dono ou um administrador do workspace concede cargo de administrador'
                using errcode = '42501';
        end if;
        return new;
    end if;

    -- equipe ATIVA da agência gerencia membros, menos o cargo de administrador
    if public.is_active_agency_member(old.workspace_id) then
        if not v_admin and (
            lower(btrim(coalesce(old.role, ''))) in ('admin', 'owner')
            or lower(btrim(coalesce(new.role, ''))) in ('admin', 'owner')
        ) then
            raise exception 'só o dono ou um administrador do workspace concede cargo de administrador ou altera um administrador'
                using errcode = '42501';
        end if;
        return new;
    end if;
    if new.workspace_id is distinct from old.workspace_id
        or new.email is distinct from old.email
        or new.role is distinct from old.role
        or new.user_type is distinct from old.user_type
        or new.linked_client_id is distinct from old.linked_client_id
        or new.base_salary is distinct from old.base_salary
        or new.commission_rate is distinct from old.commission_rate
        or new.is_accounting_staff is distinct from old.is_accounting_staff
        or new.pix_key is distinct from old.pix_key
        or new.whatsapp_notifications is distinct from old.whatsapp_notifications
        or new.invited_at is distinct from old.invited_at
    then
        raise exception 'sem permissão para alterar esses campos do membro'
            using errcode = '42501';
    end if;
    if new.user_id is distinct from old.user_id and new.user_id is distinct from auth.uid() then
        raise exception 'só é possível vincular o próprio login' using errcode = '42501';
    end if;
    if new.status is distinct from old.status then
        if not (new.status = 'active' and old.status in ('invited', 'pending')) then
            raise exception 'sem permissão para alterar o status' using errcode = '42501';
        end if;
        -- Ativação: só da própria linha e só de convite nunca aceito.
        if new.user_id is distinct from auth.uid()
            or (old.user_id is not null and old.user_id is distinct from auth.uid())
            or old.joined_at is not null
        then
            new.status := old.status;
            new.joined_at := old.joined_at;
        end if;
    elsif new.joined_at is distinct from old.joined_at then
        raise exception 'sem permissão para alterar a data de entrada' using errcode = '42501';
    end if;
    return new;
end;
$$;

revoke all on function public.team_members_guard_self_update() from public, anon, authenticated;

-- O trigger de UPDATE já existe (20261018120000); o de INSERT é novo e usa a mesma função.
drop trigger if exists team_members_guard_insert on public.team_members;
create trigger team_members_guard_insert
    before insert on public.team_members
    for each row execute function public.team_members_guard_self_update();

-- ─────────────────────────── 12. conferência ───────────────────────────
-- Aborta (a transação inteira volta) se, depois de tudo, o navegador ainda
-- conseguir ler token/segredo ou escrever onde não deve.
do $$
declare
  v_role text;
  v_tab text;
  v_n integer;
begin
  foreach v_role in array array['anon', 'authenticated'] loop
    if has_column_privilege(v_role, 'public.fb_connections', 'access_token', 'SELECT') then
      raise exception 'Conferência falhou: access_token de fb_connections ainda legível por %.', v_role;
    end if;

    foreach v_tab in array array['public.fb_connections', 'public.ad_accounts', 'public.client_daily_metrics',
                                 'public.campaigns', 'public.insights', 'public.meta_oauth_states'] loop
      -- has_any_column_privilege pega também grant de coluna (inclusive de outro grantor).
      if has_any_column_privilege(v_role, v_tab, 'INSERT')
         or has_any_column_privilege(v_role, v_tab, 'UPDATE')
         or has_table_privilege(v_role, v_tab, 'DELETE') then
        raise exception 'Conferência falhou: % ainda tem escrita em %.', v_role, v_tab;
      end if;
    end loop;

    if has_table_privilege(v_role, 'public.meta_oauth_states', 'SELECT') then
      raise exception 'Conferência falhou: % lê meta_oauth_states.', v_role;
    end if;

    if to_regclass('public.v_agency_clients_visible') is not null
       and (has_table_privilege(v_role, 'public.v_agency_clients_visible', 'SELECT')
            or has_table_privilege(v_role, 'public.v_agency_clients_visible', 'UPDATE')) then
      raise exception 'Conferência falhou: % ainda acessa v_agency_clients_visible.', v_role;
    end if;
    if to_regclass('public.dw_v_meta_vs_shopify_daily') is not null
       and has_table_privilege(v_role, 'public.dw_v_meta_vs_shopify_daily', 'SELECT') then
      raise exception 'Conferência falhou: % ainda lê dw_v_meta_vs_shopify_daily.', v_role;
    end if;

    if (to_regprocedure('public._get_internal_secret()') is not null
          and has_function_privilege(v_role, 'public._get_internal_secret()', 'EXECUTE'))
       or (to_regprocedure('public.get_lever_mcp_internal_secret()') is not null
          and has_function_privilege(v_role, 'public.get_lever_mcp_internal_secret()', 'EXECUTE')) then
      raise exception 'Conferência falhou: % ainda executa a função do segredo interno.', v_role;
    end if;
  end loop;

  foreach v_role in array array['anon'] loop
    foreach v_tab in array array['public.fb_connections', 'public.ad_accounts', 'public.client_daily_metrics',
                                 'public.campaigns', 'public.insights'] loop
      if has_any_column_privilege(v_role, v_tab, 'SELECT') then
        raise exception 'Conferência falhou: anon ainda lê %.', v_tab;
      end if;
    end loop;
  end loop;

  -- RLS ligado nas tabelas desta migration.
  select count(*) into v_n
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in ('fb_connections', 'ad_accounts', 'client_daily_metrics', 'agency_clients',
                      'campaigns', 'insights', 'meta_oauth_states')
    and c.relrowsecurity;
  if v_n <> 7 then
    raise exception 'Conferência falhou: RLS desligado em alguma tabela desta migration (% de 7 ligadas).', v_n;
  end if;

  -- Policies novas existem.
  select count(*) into v_n from pg_policies
  where schemaname = 'public'
    and policyname in ('fb_connections_agencia_le', 'ad_accounts_agencia_le', 'client_daily_metrics_loja_le',
                       'campaigns_conta_le', 'insights_conta_le',
                       'agency_clients_mesmo_workspace_insert', 'agency_clients_mesmo_workspace_update',
                       'agency_clients_mesmo_workspace_delete');
  if v_n <> 8 then
    raise exception 'Conferência falhou: % de 8 policies novas encontradas.', v_n;
  end if;

  if not exists (
    select 1 from pg_trigger
    where tgname = 'agency_clients_guard_selected_ad_accounts'
      and tgrelid = 'public.agency_clients'::regclass
  ) then
    raise exception 'Conferência falhou: trigger de selected_ad_accounts ausente.';
  end if;
end $$;

-- ═══════════════════════════════ ROLLBACK ═══════════════════════════════
-- Emergência: volta policies, grants, opções das views, ACL das funções e o
-- trigger de team_members ao estado REAL guardado no bloco 1 (meta_multibm_bkp).
-- Rodar como postgres, numa transação. Inseguro (reabre as falhas).
-- Não volta: tokens das linhas legadas zeradas no bloco 3 (é preciso reconectar)
-- e o access_token/FK de ad_accounts (a coluna volta vazia e sem FK).
--
-- begin;
-- -- objetos novos (o trigger de INSERT sai antes de a função antiga voltar: ela lê OLD)
-- drop trigger if exists team_members_guard_insert on public.team_members;
-- drop trigger if exists agency_clients_guard_selected_ad_accounts on public.agency_clients;
-- drop function if exists public.agency_clients_guard_selected_ad_accounts();
-- drop policy if exists agency_clients_mesmo_workspace_insert on public.agency_clients;
-- drop policy if exists agency_clients_mesmo_workspace_update on public.agency_clients;
-- drop policy if exists agency_clients_mesmo_workspace_delete on public.agency_clients;
-- drop policy if exists client_daily_metrics_loja_le on public.client_daily_metrics;
-- drop policy if exists ad_accounts_agencia_le on public.ad_accounts;
-- drop policy if exists fb_connections_agencia_le on public.fb_connections;
-- drop policy if exists campaigns_conta_le on public.campaigns;
-- drop policy if exists insights_conta_le on public.insights;
-- drop table if exists public.meta_oauth_states;
--
-- -- estrutura de ad_accounts e fb_connections
-- drop index if exists public.ad_accounts_connection_id_idx;
-- alter table public.ad_accounts drop constraint if exists ad_accounts_account_id_formato;
-- alter table public.ad_accounts drop constraint if exists ad_accounts_workspace_account_key;
-- alter table public.ad_accounts alter column account_id drop not null;
-- alter table public.ad_accounts alter column workspace_id drop not null;
-- alter table public.ad_accounts
--   drop column if exists last_seen_at,
--   drop column if exists account_status,
--   drop column if exists business_name,
--   drop column if exists connection_id,
--   add column if not exists access_token text,
--   add column if not exists user_id uuid;
-- -- default original de ad_accounts.id: ver meta_multibm_bkp.colunas
-- drop index if exists public.fb_connections_um_padrao_por_workspace;
-- alter table public.fb_connections drop constraint if exists fb_connections_workspace_fb_user_key;
-- alter table public.fb_connections drop constraint if exists fb_connections_fb_user_id_obrigatorio;
-- alter table public.fb_connections drop constraint if exists fb_connections_user_id_fkey;
-- do $$ declare r record; begin
--   for r in select * from meta_multibm_bkp.restricoes where tabela = 'fb_connections' loop
--     execute format('alter table public.fb_connections add constraint %I %s', r.conname, r.definicao);
--   end loop;
-- end $$;
--
-- -- policies e RLS originais (drop de qualquer policy restante antes de recriar)
-- do $$ declare r record; begin
--   for r in select tablename, policyname from pg_policies
--            where schemaname = 'public'
--              and tablename in ('fb_connections','ad_accounts','client_daily_metrics','campaigns','insights') loop
--     execute format('drop policy if exists %I on public.%I', r.policyname, r.tablename);
--   end loop;
--   for r in select * from meta_multibm_bkp.politicas loop
--     execute format('drop policy if exists %I on public.%I', r.policyname, r.tablename);
--     execute format('create policy %I on public.%I as %s for %s to %s%s%s',
--       r.policyname, r.tablename, r.permissive, r.cmd, array_to_string(r.roles, ', '),
--       case when r.qual is not null then format(' using (%s)', r.qual) else '' end,
--       case when r.with_check is not null then format(' with check (%s)', r.with_check) else '' end);
--   end loop;
--   for r in select * from meta_multibm_bkp.rls where not relrowsecurity loop
--     execute format('alter table public.%I disable row level security', r.tabela);
--   end loop;
-- end $$;
--
-- -- grants originais de anon/authenticated/PUBLIC (tabelas, colunas e views)
-- do $$ declare r record; begin
--   for r in select * from meta_multibm_bkp.grants_tabela loop
--     execute format('grant %s on public.%I to %s', r.privilege_type, r.table_name, r.grantee);
--   end loop;
--   for r in select * from meta_multibm_bkp.grants_coluna loop
--     execute format('grant %s (%I) on public.%I to %s', r.privilege_type, r.column_name, r.table_name, r.grantee);
--   end loop;
--   for r in select * from meta_multibm_bkp.opcoes_view loop
--     execute format('alter view public.%I reset (security_invoker)', r.view_name);
--     if r.reloptions is not null then
--       execute format('alter view public.%I set (%s)', r.view_name, array_to_string(r.reloptions, ', '));
--     end if;
--   end loop;
-- end $$;
--
-- -- funções: ACL do segredo e definição antiga do trigger de team_members
-- do $$ declare r record; begin
--   for r in select * from meta_multibm_bkp.funcoes loop
--     if r.definicao is not null then execute r.definicao; end if;
--     if r.acl is null then
--       execute format('grant execute on function %s to public', r.assinatura);
--     end if;
--   end loop;
-- end $$;
-- drop function if exists public.can_read_meta_account(text);
-- drop function if exists public.is_active_agency_member(uuid);
-- commit;
-- -- Depois de conferir, o retrato pode sair: drop schema meta_multibm_bkp cascade;
