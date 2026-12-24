-- ═══════════════════════════════════════════════════════════════════════════
--  Respuestas del usuario: dónde invierte y por qué canceló   (24 dic 2026)
--  ───────────────────────────────────────────────────────────────────────
--  kind = 'broker_origen' → «¿Dónde tienes tus inversiones?», tras el cuestionario.
--         answer: compatible | no_compatible | no_invierte | prefiere_no
--         detail: el bróker (slug del catálogo, o lo que escribió).
--  kind = 'cancelacion'   → «¿Qué pasó?», una vez por suscripción cancelada.
--         answer: broker | olvido | utilidad | precio | otro | sin_respuesta
--         ref:    fecha en la que termina el acceso (AAAA-MM-DD).
--  Se borra con la cuenta (cascade): es dato personal. Re-ejecutable.
-- ═══════════════════════════════════════════════════════════════════════════

create table if not exists public.user_feedback (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('broker_origen','cancelacion')),
  ref         text not null default '' check (char_length(ref) <= 40),
  answer      text not null check (char_length(answer) <= 40),
  detail      text null check (detail is null or char_length(detail) <= 500),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (user_id, kind, ref)
);

create index if not exists user_feedback_kind_idx on public.user_feedback(kind, created_at desc);

create or replace function public.user_feedback_touch()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.user_feedback_touch() from public, anon, authenticated;

drop trigger if exists user_feedback_touch_trg on public.user_feedback;
create trigger user_feedback_touch_trg before update on public.user_feedback
  for each row execute function public.user_feedback_touch();

-- RLS: cada usuario ve y escribe SÓLO lo suyo. No puede borrar.
alter table public.user_feedback enable row level security;
alter table public.user_feedback force row level security;

drop policy if exists user_feedback_select_own on public.user_feedback;
create policy user_feedback_select_own on public.user_feedback
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_feedback_insert_own on public.user_feedback;
create policy user_feedback_insert_own on public.user_feedback
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_feedback_update_own on public.user_feedback;
create policy user_feedback_update_own on public.user_feedback
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

revoke all on table public.user_feedback from anon, authenticated;
grant select, insert, update on table public.user_feedback to authenticated;
