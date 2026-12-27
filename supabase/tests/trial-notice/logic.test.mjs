import test from 'node:test';
import assert from 'node:assert/strict';
import { momento, decide, texto, estadoPrueba, procesar, horaLocal } from '../../functions/_shared/trial-notice.js';
const H = 3600e3, OTX = '1000', PID = 'com.portivapp.portafolio.anual';
const EXP = Date.parse('2027-01-07T21:40:00Z');           // 15:40 en Ciudad de México
const TZ = 'America/Mexico_City';
const sub = (o = {}) => ({ subscriptions: { [PID]: { period_type: 'trial', expires_date: new Date(EXP).toISOString(), ...o } } });
const cand = { user_id: 'u', original_transaction_id: OTX, product_id: PID, is_sandbox: false, expires_at: new Date(EXP).toISOString() };
const TERMS = { product_id: PID, price_text: 'US$49.99', period: 'year', timezone: TZ, lang: 'es' };
function mundo(o = {}) {
  const w = { row: null, pushes: [], ...o };
  w.d = { now: () => w.now ?? EXP - 47 * H, rc: async () => { if (w.rcFail) throw new Error('x'); return w.sub ?? sub(); },
    tokens: async () => w.tokens ?? [{ token: 't', timezone: TZ }], terms: async () => w.terms === undefined ? TERMS : w.terms,
    code: async () => !!w.code, note: async (_c, n) => { w.row = { ...w.row, ...n }; },
    claim: async () => { if (w.row && w.row.status !== 'pending') return false; w.row = { status: 'sending' }; return true; },
    push: async (_k, t) => { w.pushes.push(t); return w.apns ?? { ok: true }; } };
  return w;
}
test('momento: 48 h de día; de noche se adelanta, nunca se atrasa', () => {
  assert.equal(momento(EXP, TZ), EXP - 48 * H);
  for (let i = 0; i < 24; i++) for (const tz of [TZ, 'America/New_York', 'Europe/Madrid', 'Asia/Kolkata']) {
    const e = EXP + i * H, m = momento(e, tz), h = horaLocal(m, tz);
    assert.ok(h >= 9 && h < 21, `${tz} ${h}`); assert.ok(m <= e - 48 * H && m >= e - 61 * H);
  }
});
test('siempre hay una pasada horaria válida antes del corte', () => {
  for (let i = 0; i < 24; i++) { let n = 0; const e = EXP + i * H;
    for (let t = e - 62 * H; t < e; t += H) if (decide(t, e, TZ) === 'send') n++; assert.ok(n >= 1); }
});
test('texto: fecha, precio y cómo cancelar', () => {
  const t = texto({ expMs: EXP, tz: TZ, price: 'US$49.99', period: 'year', lang: 'es' });
  console.log(t.titulo + '\n' + t.cuerpo);
  assert.equal(t.titulo, 'Tu prueba gratis termina el jueves 7 de enero');
  assert.match(t.cuerpo, /US\$49\.99 al año/); assert.match(t.cuerpo, /miércoles 6 de enero, 15:40/); assert.match(t.cuerpo, /Suscripciones/);
  const e = texto({ expMs: EXP, tz: TZ, price: '$4.99', period: 'month', lang: 'en' });
  console.log(e.titulo + '\n' + e.cuerpo); assert.match(e.titulo, /Thursday, January 7/);
});
test('prueba nueva: se envía una vez', async () => {
  const w = mundo(); assert.equal((await procesar(cand, w.d)).status, 'sent');
  await procesar(cand, w.d); assert.equal(w.pushes.length, 1);
});
test('cancelada: nunca; si reactiva, sí', async () => {
  const w = mundo({ sub: sub({ unsubscribe_detected_at: '2027-01-01T00:00:00Z' }) });
  assert.deepEqual(await procesar(cand, w.d), { status: 'pending', reason: 'canceled' }); assert.equal(w.pushes.length, 0);
  w.sub = sub(); assert.equal((await procesar(cand, w.d)).status, 'sent');
});
test('cancelada hasta el final: skipped', async () => {
  const w = mundo({ now: EXP - 20 * H, sub: sub({ unsubscribe_detected_at: 'x' }) });
  assert.equal((await procesar(cand, w.d)).status, 'skipped');
});
test('sin notificaciones: queda registrado como fallo; si las activa a tiempo, sale', async () => {
  const w = mundo({ tokens: [] }); assert.equal((await procesar(cand, w.d)).status, 'pending');
  w.now = EXP - 20 * H; assert.deepEqual(await procesar(cand, w.d), { status: 'failed', reason: 'no_permission' });
  const x = mundo({ tokens: [] }); await procesar(cand, x.d); x.tokens = [{ token: 't', timezone: TZ }];
  assert.equal((await procesar(cand, x.d)).status, 'sent');
});
test('RevenueCat caído: no se envía a ciegas', async () => {
  const w = mundo({ rcFail: true }); assert.equal((await procesar(cand, w.d)).reason, 'store_unavailable'); assert.equal(w.pushes.length, 0);
});
test('Apple rechaza: failed con motivo', async () => {
  const w = mundo({ apns: { ok: false, reason: 'Unregistered' } }); const r = await procesar(cand, w.d);
  assert.equal(r.status, 'failed'); assert.match(r.reason, /Unregistered/);
});
test('vencimiento real manda (código +7 días) y sin precio no se inventa', async () => {
  const e = EXP + 7 * 24 * H, w = mundo({ sub: sub({ expires_date: new Date(e).toISOString() }) });
  assert.equal((await procesar(cand, w.d)).reason, 'early');
  const x = mundo({ terms: null }); await procesar(cand, x.d); assert.match(x.pushes[0].cuerpo, /el precio de tu plan/);
});
test('ya paga: no se avisa', async () => {
  const w = mundo({ sub: sub({ period_type: 'normal' }) }); assert.equal((await procesar(cand, w.d)).status, 'skipped');
  assert.equal(estadoPrueba(null, OTX, PID).estado, 'unknown');
});
