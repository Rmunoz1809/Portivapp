-- ═══════════════════════════════════════════════════════════════════════════
--  Aviso antes del cobro + embudo de la prueba   (27 dic 2026)
--  ───────────────────────────────────────────────────────────────────────
--  Una notificación, una sola vez por prueba, ~48 h antes del vencimiento REAL.
--  Nace APAGADO: con trial_notice_config.enabled = false sólo ve la promesa y recibe
--  el aviso quien esté en test_uids. El mismo interruptor gobierna lo que promete la
--  pantalla de pago (trial_notice_on), para que nunca prometa un aviso que no sale.
--  Re-ejecutable.
-- ═══════════════════════════════════════════════════════════════════════════

create table if not exists public.trial_notice_config (
  id        boolean primary key default true check (id),
  enabled   boolean not null default false,
  test_uids uuid[]  not null default '{}'
);
insert into public.trial_notice_config (id) values (true) on conflict do nothing;
alter table public.trial_notice_config enable row level security;
revoke all on public.trial_notice_config from anon, authenticated;

create or replace function public.trial_notice_on()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select c.enabled or (select auth.uid()) = any(c.test_uids)
                     from public.trial_notice_config c), false);
$$;
revoke all on function public.trial_notice_on() from public, anon;
grant execute on function public.trial_notice_on() to authenticated;

-- Precio que la persona VIO en la App Store al empezar: RevenueCat manda price = 0 en la prueba.
create table if not exists public.trial_terms (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  product_id text not null check (char_length(product_id) between 1 and 120),
  price_text text not null check (char_length(price_text) between 1 and 40),
  period     text not null check (period in ('month','year')),
  timezone   text not null check (char_length(timezone) between 1 and 64),
  lang       text not null default 'es' check (lang in ('es','en')),
  updated_at timestamptz not null default now()
);
alter table public.trial_terms enable row level security;
drop policy if exists trial_terms_own on public.trial_terms;
create policy trial_terms_own on public.trial_terms for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.trial_terms from anon, authenticated;
grant select, insert, update on public.trial_terms to authenticated;

-- Registro del aviso. UNIQUE por prueba = una sola vez, aunque el cron se solape.
create table if not exists public.trial_notices (
  id                      bigserial primary key,
  user_id                 uuid not null references auth.users(id) on delete cascade,
  original_transaction_id text not null,
  is_sandbox              boolean not null default false,
  expires_at              timestamptz not null,
  -- pending → sending → sent | failed ;  pending → skipped (canceló, pagó, reembolso)
  status                  text not null default 'pending'
                          check (status in ('pending','sending','sent','failed','skipped')),
  reason                  text,
  attempts                int not null default 0,
  title                   text,
  body                    text,
  sent_at                 timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  unique (user_id, original_transaction_id)
);
create index if not exists trial_notices_status_idx on public.trial_notices(status, expires_at);
alter table public.trial_notices enable row level security;
revoke all on public.trial_notices from anon, authenticated;

-- Pruebas que vencen pronto y aún no tienen aviso cerrado. Hasta 62 h antes: si las 48 h
-- caen de noche el aviso se ADELANTA a la tarde anterior.
create or replace function public.trial_notice_candidates(p_now timestamptz, p_uid uuid default null)
returns table (user_id uuid, original_transaction_id text, product_id text, is_sandbox boolean, expires_at timestamptz)
language sql stable security definer set search_path = '' as $$
  with cfg as (select enabled, test_uids from public.trial_notice_config),
  t as (
    select distinct on (e.user_id) e.user_id,
           e.payload->>'original_transaction_id' otx, e.payload->>'product_id' pid,
           (e.payload->>'environment') = 'SANDBOX' sandbox,
           to_timestamp((e.payload->>'expiration_at_ms')::bigint / 1000.0) ex
      from public.subscription_events e
     where e.type = 'INITIAL_PURCHASE' and e.payload->>'period_type' = 'TRIAL'
       and upper(e.store) in ('APP_STORE','MAC_APP_STORE')
       and (p_uid is null or e.user_id = p_uid)
     order by e.user_id, e.event_ms desc
  )
  select t.user_id, t.otx, t.pid, t.sandbox, t.ex
    from t join auth.users u on u.id = t.user_id cross join cfg
   where t.otx is not null
     and (p_uid is not null or (t.ex > p_now and t.ex <= p_now + interval '62 hours'))
     and (t.user_id = any(cfg.test_uids) or (cfg.enabled and not t.sandbox and p_uid is null))
     and not exists (select 1 from public.trial_notices n
                      where n.user_id = t.user_id and n.original_transaction_id = t.otx
                        and n.status <> 'pending');
$$;
revoke all on function public.trial_notice_candidates(timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.trial_notice_candidates(timestamptz, uuid) to service_role;

-- ── Embudo ──────────────────────────────────────────────────────────────────
-- Sólo hace falta apuntar la pantalla vista; lo demás ya lo sabe el servidor.
create table if not exists public.paywall_views (
  id bigserial primary key,
  user_id        uuid not null default auth.uid() references auth.users(id) on delete cascade,
  origin         text not null default '' check (char_length(origin) <= 24),
  trial_eligible boolean not null default false,
  timeline       boolean not null default false,
  created_at     timestamptz not null default now()
);
create index if not exists paywall_views_user_idx on public.paywall_views(user_id, created_at);
alter table public.paywall_views enable row level security;
drop policy if exists paywall_views_insert_own on public.paywall_views;
create policy paywall_views_insert_own on public.paywall_views for insert to authenticated
  with check ((select auth.uid()) = user_id);
revoke all on public.paywall_views from anon, authenticated;
grant insert (user_id, origin, trial_eligible, timeline) on public.paywall_views to authenticated;
grant usage on sequence public.paywall_views_id_seq to authenticated;

create or replace view public.trial_funnel with (security_invoker = true) as
with v as (select user_id, min(created_at) first_view, count(*) views, bool_or(timeline) saw_timeline
             from public.paywall_views group by 1),
t as (select distinct on (user_id) user_id, payload->>'original_transaction_id' otx,
             to_timestamp((payload->>'purchased_at_ms')::bigint / 1000.0) started_at,
             to_timestamp((payload->>'expiration_at_ms')::bigint / 1000.0) ends_at
        from public.subscription_events
       where type = 'INITIAL_PURCHASE' and payload->>'period_type' = 'TRIAL'
         and payload->>'environment' = 'PRODUCTION'
       order by user_id, event_ms desc)
select coalesce(v.user_id, t.user_id) user_id, v.first_view, v.views, v.saw_timeline,
       t.started_at trial_started_at, t.ends_at trial_ends_at,
       (select min(coalesce(b.connected_at, b.first_seen)) from public.broker_connections b
         where b.user_id = t.user_id) broker_connected_at,
       exists (select 1 from public.subscription_events c
                where c.user_id = t.user_id and c.type = 'CANCELLATION'
                  and c.payload->>'original_transaction_id' = t.otx
                  and to_timestamp(c.event_ms / 1000.0) <= t.started_at + interval '1 hour') canceled_first_hour,
       n.status notice_status, n.reason notice_reason, n.sent_at notice_sent_at,
       (select min(to_timestamp(p.event_ms / 1000.0)) from public.subscription_events p
         where p.user_id = t.user_id and p.type = 'RENEWAL'
           and p.payload->>'original_transaction_id' = t.otx
           and (p.payload->>'price')::numeric > 0) paid_at
  from v full join t on t.user_id = v.user_id
  left join public.trial_notices n on n.user_id = t.user_id and n.original_transaction_id = t.otx;
revoke all on public.trial_funnel from anon, authenticated;

-- Cada hora al minuto 20. Apagado, la función responde sin mirar a nadie más que test_uids.
select cron.unschedule('trial-notice') where exists (select 1 from cron.job where jobname = 'trial-notice');
select cron.schedule('trial-notice', '20 * * * *', $cron$
  select net.http_post(
    url     := 'https://zblhifszlhdgkhnymwjh.supabase.co/functions/v1/trial-notice',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret',
      coalesce((select decrypted_secret from vault.decrypted_secrets where name = 'push_cron_secret'), '')),
    body    := '{}'::jsonb, timeout_milliseconds := 120000);
$cron$);
