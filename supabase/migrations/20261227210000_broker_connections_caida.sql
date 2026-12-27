-- ═══════════════════════════════════════════════════════════════════════════
--  Cuándo se cayó cada conexión de bróker   (27 dic 2026)
--  ───────────────────────────────────────────────────────────────────────
--  Dos conexiones de Interactive Brokers se cayeron y no había forma de saber cuándo:
--  SnapTrade da la fecha (disabled_date) y se tiraba. Sin ella no se distingue un fallo
--  general (todas el mismo día) de un token que caducó (a N días de conectar).
--  Re-ejecutable.
-- ═══════════════════════════════════════════════════════════════════════════
alter table public.broker_connections add column if not exists disabled_at timestamptz;
comment on column public.broker_connections.disabled_at is
  'Fecha en que SnapTrade deshabilitó la conexión (disabled_date). NULL = viva. La última caída se conserva en last_disabled_at.';
alter table public.broker_connections add column if not exists last_disabled_at timestamptz;
