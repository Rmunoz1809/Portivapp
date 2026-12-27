import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb } from '../creators/harness.mjs';
const A = '00000000-0000-4000-8000-00000000000a', B = '00000000-0000-4000-8000-00000000000b';
const mig = readFileSync(new URL('../../migrations/20261227120000_aviso_fin_de_prueba.sql', import.meta.url), 'utf8');
const brk = readFileSync(new URL('../../migrations/20261224210000_broker_connections.sql', import.meta.url), 'utf8');
async function db0() {
  const db = await freshDb();
  await db.exec(`create schema if not exists cron; create table if not exists cron.job(jobname text, schedule text, command text);
    create or replace function cron.schedule(a text,b text,c text) returns bigint language sql as 'insert into cron.job values($1,$2,$3); select 1::bigint';
    create or replace function cron.unschedule(a text) returns boolean language sql as 'delete from cron.job where jobname=$1; select true';
    create schema if not exists net; create schema if not exists vault; create table if not exists vault.decrypted_secrets(name text, decrypted_secret text);
    create or replace function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as 'select 1::bigint';`);
  await db.exec(brk); await db.exec(mig); await db.exec(mig);   // dos veces: re-ejecutable
  await db.exec(`insert into auth.users(id) values('${A}'),('${B}')`);
  return db;
}
const ev = (db, id, u, type, o) => db.query(`insert into subscription_events values($1,$2,$3,'APP_STORE',$4,$5)`,
  [id, u, type, o.at, { period_type: 'TRIAL', environment: 'PRODUCTION', original_transaction_id: 'o' + u, product_id: 'p', price: 0, purchased_at_ms: o.at, expiration_at_ms: o.exp, ...o.x }]);
const cands = async (db, uid = null) => (await db.query('select * from trial_notice_candidates(now(), $1)', [uid])).rows;
const as = async (db, u, sql) => { await db.exec(`set request.jwt.claim.sub='${u}'; set role authenticated`); try { return await db.query(sql); } finally { await db.exec('reset role'); } };
const D = 864e5, now = Date.now();
test('apagado: nadie; test_uids: sólo esa cuenta; encendido: producción sin sandbox', async () => {
  const db = await db0();
  await ev(db, '1', A, 'INITIAL_PURCHASE', { at: now - 12 * D, exp: now + 2 * D });
  await ev(db, '2', B, 'INITIAL_PURCHASE', { at: now - 12 * D, exp: now + 2 * D, x: { environment: 'SANDBOX' } });
  assert.equal((await cands(db)).length, 0);
  assert.equal((await as(db, A, 'select trial_notice_on() v')).rows[0].v, false);
  await db.exec(`update trial_notice_config set test_uids='{${B}}'`);
  assert.deepEqual((await cands(db)).map((r) => r.user_id), [B]);
  assert.equal((await as(db, B, 'select trial_notice_on() v')).rows[0].v, true);
  assert.equal((await cands(db, A)).length, 0);                       // test_uid fuera de la lista
  await db.exec(`update trial_notice_config set enabled=true, test_uids='{}'`);
  assert.deepEqual((await cands(db)).map((r) => r.user_id), [A]);
  await db.exec(`insert into trial_notices(user_id,original_transaction_id,expires_at,status) values('${A}','o${A}',now(),'sent')`);
  assert.equal((await cands(db)).length, 0);
  await assert.rejects(db.exec(`insert into trial_notices(user_id,original_transaction_id,expires_at) values('${A}','o${A}',now())`));
});
test('RLS: cada quien lo suyo; el registro no se ve', async () => {
  const db = await db0();
  await as(db, A, `insert into trial_terms(user_id,product_id,price_text,period,timezone) values('${A}','p','$4.99','month','UTC')`);
  await assert.rejects(as(db, A, `insert into trial_terms(user_id,product_id,price_text,period,timezone) values('${B}','p','$1','month','UTC')`));
  await as(db, A, `insert into paywall_views(user_id,origin,timeline) values('${A}','quiz',true)`);
  await assert.rejects(as(db, A, `insert into paywall_views(user_id) values('${B}')`));
  for (const t of ['trial_notices', 'trial_notice_config', 'trial_funnel', 'paywall_views']) await assert.rejects(as(db, A, `select * from ${t}`), t);
  await assert.rejects(as(db, A, `select * from trial_notice_candidates(now(),null)`));
});
test('embudo: los seis eventos', async () => {
  const db = await db0(), t = now - 15 * D;
  await as(db, A, `insert into paywall_views(user_id,origin,timeline) values('${A}','quiz',true)`);
  await ev(db, '1', A, 'INITIAL_PURCHASE', { at: t, exp: t + 14 * D });
  await ev(db, '2', A, 'CANCELLATION', { at: t + 6e5, exp: t + 14 * D });
  await ev(db, '3', A, 'RENEWAL', { at: t + 14 * D, exp: t + 44 * D, x: { price: 4.99, period_type: 'NORMAL' } });
  await db.exec(`insert into broker_connections(connection_id,user_id,connected_at) values('c','${A}',now());
    insert into trial_notices(user_id,original_transaction_id,expires_at,status,sent_at) values('${A}','o${A}',now(),'sent',now())`);
  const r = (await db.query('select * from trial_funnel')).rows[0];
  assert.ok(r.first_view && r.trial_started_at && r.broker_connected_at && r.canceled_first_hour && r.notice_status === 'sent' && r.paid_at);
});
