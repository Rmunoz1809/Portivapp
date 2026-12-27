// Lógica pura del aviso antes del cobro: cuándo, qué dice y qué hacer con cada prueba.
// JS sin dependencias para que lo importen Deno (trial-notice) y Node (las pruebas).
const H = 3600000;
export const ANTES_H = 48;      // cuándo toca
export const CORTE_H = 25;      // Apple pide cancelar 24 h antes: más tarde el aviso ya no sirve
const DESDE = 9, HASTA = 21;    // horas locales en las que se puede molestar: [9, 21)

export function zonaValida(tz) {
  try { new Intl.DateTimeFormat("es", { timeZone: tz }); return tz; } catch { return "America/New_York"; }
}
export function horaLocal(ms, tz) {
  return +new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date(ms));
}
/** Momento del aviso: 48 h antes; si cae de noche se ADELANTA a las 20 h locales. */
export function momento(expMs, tz) {
  const t = expMs - ANTES_H * H, h = horaLocal(t, tz);
  if (h >= HASTA) return t - (h - (HASTA - 1)) * H;
  if (h < DESDE) return t - (h + 24 - (HASTA - 1)) * H;
  return t;
}
/** 'early' | 'send' | 'night' | 'late' */
export function decide(now, expMs, tz) {
  if (now >= expMs - CORTE_H * H) return "late";
  if (now < momento(expMs, tz)) return "early";
  const h = horaLocal(now, tz);
  return h >= DESDE && h < HASTA ? "send" : "night";
}

/** price/period pueden faltar: se avisa igual, sin inventar una cifra. */
export function texto({ expMs, tz, price, period, lang, code }) {
  const en = lang === "en", loc = en ? "en-US" : "es";
  const dia = (ms) => new Intl.DateTimeFormat(loc, { timeZone: tz, weekday: "long", day: "numeric", month: "long" })
    .format(new Date(ms)).replace(/^(\p{L}+), /u, en ? "$1, " : "$1 ");
  const hora = (ms) => new Intl.DateTimeFormat(loc, { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(ms));
  const lim = expMs - 24 * H;
  if (en) {
    const cobro = price ? `${price} per ${period === "year" ? "year" : "month"}` : "your plan's price";
    return { titulo: `Your free trial ends ${dia(expMs)}`,
      cuerpo: `Apple will then charge ${cobro}.${code ? " Your code may add free days." : ""} To avoid it, cancel before ${dia(lim)}, ${hora(lim)}: Settings › your name › Subscriptions.` };
  }
  const cobro = price ? `${price} al ${period === "year" ? "año" : "mes"}` : "el precio de tu plan";
  return { titulo: `Tu prueba gratis termina el ${dia(expMs)}`,
    cuerpo: `Después, Apple te cobrará ${cobro}.${code ? " Tu código puede sumar días gratis." : ""} Para evitarlo, cancela antes del ${dia(lim)}, ${hora(lim)}: Ajustes › tu nombre › Suscripciones.` };
}

/** Lee la respuesta de RevenueCat (v1/subscribers). Ante la duda, 'unknown': no se envía. */
export function estadoPrueba(subscriber, otx, productId) {
  const subs = subscriber?.subscriptions;
  if (!subs) return { estado: "unknown" };
  // El plan vigente de la persona: si cambió de mensual a anual durante la prueba, manda el nuevo.
  const vivos = Object.entries(subs).filter(([, s]) => s?.period_type === "trial" && !s.refunded_at)
    .sort((a, b) => Date.parse(b[1].expires_date) - Date.parse(a[1].expires_date));
  if (!vivos.length) return { estado: subs[productId] ? "not_trial" : "unknown" };
  const [pid, s] = vivos[0];
  const expMs = Date.parse(s.expires_date);
  if (!Number.isFinite(expMs)) return { estado: "unknown" };
  if (s.unsubscribe_detected_at) return { estado: "canceled", expMs, productId: pid };
  return { estado: "trial", expMs, productId: pid };
}

/**
 * Procesa UNA prueba. `d` son los efectos (base, RevenueCat, Apple), inyectados para probarlo.
 * d.now(expMs) · d.rc(uid) · d.tokens(uid) · d.terms(uid) · d.code(uid)
 * d.note(c, {status, reason, expMs}) · d.claim(c) → bool · d.push(token, texto, expMs) → {ok, reason}
 */
export async function procesar(c, d) {
  const cierra = async (status, reason, expMs, extra) => {
    await d.note(c, { status, reason, expMs, ...extra });
    return { status, reason };
  };
  const [terms, tokens] = await Promise.all([d.terms(c.user_id), d.tokens(c.user_id)]);
  const tz = zonaValida(tokens[0]?.timezone || terms?.timezone || "America/New_York");

  let sub;
  try { sub = await d.rc(c.user_id); } catch { sub = null; }
  const e = sub ? estadoPrueba(sub, c.original_transaction_id, c.product_id) : { estado: "unknown" };
  const expMs = e.expMs ?? Date.parse(c.expires_at);
  const cuando = decide(d.now(expMs), expMs, tz);

  if (e.estado === "not_trial") return cierra("skipped", "not_trial", expMs);
  // Quien canceló puede reactivar: se deja pendiente hasta el corte.
  if (e.estado === "canceled") return cierra(cuando === "late" ? "skipped" : "pending", "canceled", expMs);
  if (cuando === "early" || cuando === "night") return { status: "wait", reason: cuando };
  if (e.estado === "unknown") return cierra(cuando === "late" ? "failed" : "pending", "store_unavailable", expMs);
  // Si activa los avisos dentro de la ventana, la próxima pasada se lo manda.
  if (!tokens.length) return cierra(cuando === "late" ? "failed" : "pending", "no_permission", expMs);
  if (cuando === "late") return cierra("failed", "too_late", expMs);

  const mismo = terms && terms.product_id === e.productId;
  const t = texto({ expMs, tz, price: mismo ? terms.price_text : "", period: mismo ? terms.period : "",
    lang: terms?.lang, code: await d.code(c.user_id) });
  // Se reserva ANTES de enviar: si algo se corta a medias, mejor ningún segundo aviso.
  if (!await d.claim(c, expMs)) return { status: "wait", reason: "claimed" };
  let ok = false, reason = "";
  for (const k of tokens) {
    try { const r = await d.push(k, t, expMs); if (r.ok) ok = true; else reason = r.reason; }
    catch (err) { reason = String(err); }
  }
  return cierra(ok ? "sent" : "failed", ok ? (mismo ? null : "sent_without_price") : `apns: ${reason}`.slice(0, 200), expMs,
    { title: t.titulo, body: t.cuerpo });
}
