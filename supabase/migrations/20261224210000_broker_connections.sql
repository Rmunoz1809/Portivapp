-- ═══════════════════════════════════════════════════════════════════════════
--  Qué bróker conectó cada persona   (24 dic 2026)
--  ───────────────────────────────────────────────────────────────────────
--  SnapTrade es el único que sabe el nombre del bróker y lo olvida al desconectar.
--  Aquí queda apuntado (sin números de cuenta, claves ni saldos) para el panel de Rafael.
--  La llenan snaptrade-webhook (al conectar) y snaptrade-health (cada 6 h, o al momento
--  con brokers_sync_now()). Se borra con la cuenta (cascade). Re-ejecutable.
-- ═══════════════════════════════════════════════════════════════════════════
create table if not exists public.broker_connections (
  connection_id text primary key,
  user_id       uuid not null references auth.users(id) on delete cascade,
  slug          text,
  name          text,
  type          text,
  disabled      boolean not null default false,
  connected_at  timestamptz,
  first_seen    timestamptz not null default now(),
  last_seen     timestamptz not null default now(),
  ended_at      timestamptz
);
create index if not exists broker_connections_user_idx on public.broker_connections(user_id);
alter table public.broker_connections enable row level security;
revoke all on public.broker_connections from anon, authenticated;

-- Pide a snaptrade-health que apunte los brókers ahora mismo, sin avisos ni otros cambios.
create or replace function public.brokers_sync_now()
returns bigint language sql security definer set search_path = '' as $$
  select net.http_post(
    url     := 'https://zblhifszlhdgkhnymwjh.supabase.co/functions/v1/snaptrade-health',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret',
      coalesce((select decrypted_secret from vault.decrypted_secrets where name = 'snaptrade_cron_secret'), '')),
    body    := '{"brokers_only":true}'::jsonb,
    timeout_milliseconds := 60000);
$$;
revoke all on function public.brokers_sync_now() from public, anon, authenticated;
