-- Leads do formulário instantâneo da Meta (campanha de Natal da NODE, 05/12/2026) entram no CRM
-- pela edge function sync-meta-form-leads. Esta tabela guarda os ids já gravados, pra nunca
-- criar o mesmo cartão duas vezes.
create table if not exists public.meta_form_leads_sync (
  meta_lead_id text primary key,
  form_id text not null,
  synced_at timestamptz not null default now()
);

-- Só service role. Sem policy = nenhum usuário lê ou escreve.
alter table public.meta_form_leads_sync enable row level security;
revoke all on public.meta_form_leads_sync from anon, authenticated;

comment on table public.meta_form_leads_sync is
  'Ids de lead da Meta já gravados no CRM. Acesso apenas service role via edge function sync-meta-form-leads.';

-- A cada 5 min. O secret fica no vault (meta_leads_sync_secret) e na edge (META_LEADS_SYNC_SECRET).
select cron.schedule('meta-form-leads-sync-tick', '*/5 * * * *', $$
  select net.http_post(
    url := 'https://gbmbrjvkayzwhdwnqjpi.supabase.co/functions/v1/sync-meta-form-leads',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'meta_leads_sync_secret')
    ),
    body := '{"tick": true}'::jsonb,
    timeout_milliseconds := 30000
  );
$$);
