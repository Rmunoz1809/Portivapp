-- ─────────────────────────────────────────────────────────────────────────
-- Canje del código de creador DENTRO de la app (29 nov 2026)
-- ─────────────────────────────────────────────────────────────────────────
-- Antes el código era una Offer Code de Apple y solo se podía canjear en la hoja de Apple o en
-- la App Store (el usuario salía de Portiv). El dueño pidió: un campo propio en el muro, sin
-- salir nunca de la app, y canje automático si el código es válido.
--
-- Ahora: el usuario escribe el código en el muro → Edge Function creators-redeem →
--   1) creators_redeem_in_app(uid, code, false)  valida sin escribir nada;
--   2) RevenueCat: 7 días de «Portiv Pro» promocional (API v1 /promotional);
--   3) creators_redeem_in_app(uid, code, true)   guarda la atribución (source 'offer_code', las
--      mismas condiciones congeladas que el canje por Apple).
-- La comisión sigue saliendo de creators_process_event(): cuando ese usuario pague (la prueba
-- normal de 14 días convierte → RENEWAL con precio), la atribución 'offer_code' ya existe.
--
-- Reglas (las mismas del canje por Apple):
--   · código de un creador ACTIVO;
--   · un solo código por cuenta (el primero gana; pisa a la encuesta);
--   · quien ya pagó alguna vez no se atribuye (creators_paid_before);
--   · quien ya tiene Portiv Pro no canjea (no ganaría nada) — solo en la validación: en la
--     confirmación el webhook del promocional recién dado podría haber llegado ya.

create or replace function public.creators_redeem_in_app(
  p_uid uuid,
  p_code text,
  p_commit boolean default false,
  p_now timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_uid  text := p_uid::text;
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_cre  public.creators%rowtype;
  v_att  public.attributions%rowtype;
begin
  if p_uid is null then return jsonb_build_object('ok', false, 'error', 'no_user'); end if;
  if v_code !~ '^[A-Z0-9]{3,64}$' then return jsonb_build_object('ok', false, 'error', 'invalid'); end if;

  select * into v_cre from public.creators c where c.offer_code = v_code;
  if v_cre.id is null or not v_cre.active then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;

  -- Dos toques seguidos del mismo usuario no pueden atribuir dos veces.
  perform pg_advisory_xact_lock(hashtext('creators_redeem:' || v_uid));

  select * into v_att from public.attributions a where a.app_user_id = v_uid and not a.is_sandbox;
  if v_att.id is not null and v_att.source = 'offer_code' then
    return jsonb_build_object('ok', false, 'error', 'already_redeemed');
  end if;
  if not p_commit and public.has_active_entitlement(p_uid) then
    return jsonb_build_object('ok', false, 'error', 'already_pro');
  end if;
  if public.creators_paid_before(array[v_uid], null, false, p_now, '') then
    return jsonb_build_object('ok', false, 'error', 'already_customer');
  end if;

  if not p_commit then
    return jsonb_build_object('ok', true, 'creator', v_cre.name, 'code', v_code);
  end if;

  if v_att.id is null then
    insert into public.attributions (app_user_id, is_sandbox, source, creator_id, offer_code, attributed_at,
                                     commission_rate, commission_months, event_id)
    values (v_uid, false, 'offer_code', v_cre.id, v_code, p_now,
            v_cre.commission_rate, v_cre.commission_months, 'app_redeem')
    returning * into v_att;
  else
    update public.attributions
       set source = 'offer_code', creator_id = v_cre.id, offer_code = v_code, attributed_at = p_now,
           commission_rate = v_cre.commission_rate, commission_months = v_cre.commission_months,
           event_id = 'app_redeem'
     where id = v_att.id
    returning * into v_att;
  end if;
  return jsonb_build_object('ok', true, 'creator', v_cre.name, 'code', v_code, 'attribution_id', v_att.id);
end $$;

-- Solo la Edge Function (service_role). Un usuario no puede atribuirse a mano ni probar códigos
-- por SQL: pasaría por alto el paso de RevenueCat.
revoke all on function public.creators_redeem_in_app(uuid, text, boolean, timestamptz) from public, anon, authenticated;
grant execute on function public.creators_redeem_in_app(uuid, text, boolean, timestamptz) to service_role;
