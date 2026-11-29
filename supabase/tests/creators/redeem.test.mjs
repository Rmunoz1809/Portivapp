// Canje del código de creador dentro de la app: public.creators_redeem_in_app().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, addCreator, ev, send, rows, uuid, addDays, asUser } from './harness.mjs';

const T0 = new Date('2026-12-01T15:00:00Z');
const redeem = async (db, user, code, commit, now = T0) =>
  (await db.query(`select public.creators_redeem_in_app($1::uuid, $2, $3, $4::timestamptz) as r`,
    [user, code, commit, now.toISOString()])).rows[0].r;

async function base() {
  const db = await freshDb();
  const gaston = await addCreator(db, { name: 'Gastón', offer_code: 'GASTON', email: 'gaston@test.dev', payout_method: 'wise' });
  await addCreator(db, { name: 'Viejo', offer_code: 'VIEJO', active: false });
  return { db, gaston };
}

test('código válido: valida sin escribir, confirma y luego el cobro genera comisión', async () => {
  const { db, gaston } = await base();
  const u = uuid(1);
  const v = await redeem(db, u, ' gas-ton ', false);
  assert.deepEqual([v.ok, v.creator, v.code], [true, 'Gastón', 'GASTON']);
  assert.equal((await rows(db, `select * from public.attributions where app_user_id = $1`, [u])).length, 0);

  const c = await redeem(db, u, 'gaston', true);
  assert.equal(c.ok, true);
  const [a] = await rows(db, `select * from public.attributions where app_user_id = $1`, [u]);
  assert.equal(a.source, 'offer_code');
  assert.equal(a.creator_id, gaston.id);
  assert.equal(Number(a.commission_rate), 0.2);

  // 7 días promocionales ($0) → prueba de 14 días ($0) → primer cobro.
  await send(db, ev({ type: 'INITIAL_PURCHASE', user: u, store: 'PROMOTIONAL', price: 0, at: T0 }));
  await send(db, ev({ type: 'INITIAL_PURCHASE', user: u, period: 'TRIAL', price: 0, at: addDays(T0, 7) }));
  await send(db, ev({ type: 'RENEWAL', user: u, price: 4.99, at: addDays(T0, 21), trialConversion: true }));
  const com = await rows(db, `select * from public.commissions where app_user_id = $1`, [u]);
  assert.equal(com.length, 1);
  assert.equal(com[0].creator_id, gaston.id);
});

test('códigos inválidos o de creador inactivo', async () => {
  const { db } = await base();
  for (const code of ['', 'ab', 'NOEXISTE', 'viejo']) {
    assert.equal((await redeem(db, uuid(2), code, false)).error, 'invalid', code);
  }
});

test('un solo código por cuenta', async () => {
  const { db } = await base();
  await addCreator(db, { name: 'Otra', offer_code: 'OTRA' });
  const u = uuid(3);
  assert.equal((await redeem(db, u, 'GASTON', true)).ok, true);
  assert.equal((await redeem(db, u, 'OTRA', false)).error, 'already_redeemed');
  assert.equal((await redeem(db, u, 'GASTON', true)).error, 'already_redeemed');
});

test('pisa la encuesta', async () => {
  const { db, gaston } = await base();
  const u = uuid(4);
  await db.query(`insert into public.attributions (app_user_id, source, survey_source) values ($1, 'survey', 'instagram')`, [u]);
  assert.equal((await redeem(db, u, 'GASTON', true)).ok, true);
  const [a] = await rows(db, `select * from public.attributions where app_user_id = $1`, [u]);
  assert.deepEqual([a.source, a.creator_id, a.survey_source], ['offer_code', gaston.id, 'instagram']);
});

test('quien ya tiene Pro no canjea; quien ya pagó, tampoco', async () => {
  const { db } = await base();
  const pro = uuid(5);
  await db.query(`insert into public.subscriptions (user_id, entitlement_active, status, expires_at) values ($1, true, 'active', $2)`,
    [pro, addDays(new Date(), 10).toISOString()]);
  assert.equal((await redeem(db, pro, 'GASTON', false)).error, 'already_pro');
  // En la confirmación no se mira Pro (el promocional recién dado ya puede estar escrito).
  assert.equal((await redeem(db, pro, 'GASTON', true)).ok, true);

  const paid = uuid(6);
  await send(db, ev({ type: 'INITIAL_PURCHASE', user: paid, price: 4.99, at: addDays(T0, -60) }));
  assert.equal((await redeem(db, paid, 'GASTON', false)).error, 'already_customer');
});

test('un usuario no puede llamarla directamente', async () => {
  const { db } = await base();
  await assert.rejects(asUser(db, uuid(7), () => redeem(db, uuid(7), 'GASTON', true)), /permission denied/);
});
