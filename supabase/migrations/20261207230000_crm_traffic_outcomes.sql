-- Aba Tráfego do Comercial (07/12/2026): resultado final de cada lead do formulário da Meta.
-- "fechou" manda uma compra com valor pra Meta pela Conversions API (o funil completo volta pro
-- algoritmo); "perdido" só registra o motivo. Quem grava é a edge function trafego-finalizar.

-- Liga o id do lead na Meta ao cartão do CRM (a CAPI precisa do lead_id da Meta).
alter table public.meta_form_leads_sync
  add column if not exists crm_lead_id uuid references public.crm_leads(id) on delete set null;
create index if not exists meta_form_leads_sync_crm_lead_idx on public.meta_form_leads_sync (crm_lead_id);

create table if not exists public.crm_traffic_outcomes (
  crm_lead_id uuid primary key references public.crm_leads(id) on delete cascade,
  workspace_id uuid not null,
  outcome text not null check (outcome in ('fechou', 'perdido')),
  value numeric(12,2) check (value is null or value > 0),
  reason text check (reason is null or char_length(reason) <= 300),
  decided_by uuid,
  decided_at timestamptz not null default now(),
  meta_status text,
  check (outcome <> 'fechou' or value is not null)
);

-- Equipe do CRM lê. Escrita só pela edge function (service role): sem policy de escrita.
alter table public.crm_traffic_outcomes enable row level security;
revoke insert, update, delete on public.crm_traffic_outcomes from anon, authenticated;
grant select on public.crm_traffic_outcomes to authenticated;
create policy "crm_traffic_outcomes equipe le" on public.crm_traffic_outcomes
  for select to authenticated using (crm_pode_acessar(workspace_id));

comment on table public.crm_traffic_outcomes is
  'Resultado final dos leads do formulário da Meta (aba Tráfego). Escrita apenas via edge function trafego-finalizar.';
