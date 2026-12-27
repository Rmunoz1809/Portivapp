// trial-notice — «Tu prueba gratis termina el …», una sola vez, ~48 h antes del cobro real.
// La lógica está en _shared/trial-notice.js; aquí sólo se conecta con la base, RevenueCat y Apple.
//
// Encendido: trial_notice_config.enabled. Apagado, sólo atiende a test_uids.
// Prueba en sandbox (la prueba de Apple dura minutos): body {"test_uid":"…"}. Se comporta como si
// faltaran 47 h, y sólo funciona con un uid que esté en test_uids.
//
// Deploy: supabase functions deploy trial-notice --no-verify-jwt   ·   Cron: cada hora, minuto 20.
import { procesar, momento } from "../_shared/trial-notice.js";
import { admin, autorizado, enviarConFallback, borrarToken } from "../_shared/push-common.ts";

const RC_KEY = Deno.env.get("RC_SECRET_API_KEY") ?? "";
const H = 3600000;
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

const must = <T>(r: { data: T; error: any }): T => { if (r.error) throw new Error(r.error.message); return r.data; };

Deno.serve(async (req) => {
  if (!await autorizado(req)) return json({ error: "forbidden" }, 403);
  const body = await req.json().catch(() => ({}));
  const testUid = typeof body?.test_uid === "string" ? body.test_uid : null;

  const { data: cands, error } = await admin.rpc("trial_notice_candidates",
    { p_now: new Date().toISOString(), p_uid: testUid });
  if (error) return json({ error: error.message }, 500);

  const fila = (c: any) => ({
    user_id: c.user_id, original_transaction_id: c.original_transaction_id, is_sandbox: c.is_sandbox });

  const deps = {
    now: (expMs: number) => {
      if (!testUid) return Date.now();
      // 47 h antes, a una hora de día en cualquier zona: se parte del momento calculado en UTC.
      return Math.max(momento(expMs, "UTC"), expMs - 47 * H);
    },
    rc: async (uid: string) => {
      const r = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(uid)}`,
        { headers: { Authorization: `Bearer ${RC_KEY}`, accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`rc ${r.status}`);
      return (await r.json())?.subscriber ?? null;
    },
    tokens: async (uid: string) => must(await admin.from("device_tokens")
      .select("token,environment,timezone").eq("user_id", uid).order("updated_at", { ascending: false })) ?? [],
    terms: async (uid: string) => must(await admin.from("trial_terms").select("*").eq("user_id", uid).maybeSingle()),
    code: async (uid: string) => {
      const { data } = await admin.from("attributions").select("id").eq("app_user_id", uid).eq("source", "offer_code").limit(1);
      return !!data?.length;
    },
    note: async (c: any, n: any) => {
      const ahora = new Date().toISOString();
      must(await admin.from("trial_notices").upsert({
        ...fila(c), expires_at: new Date(n.expMs).toISOString(), status: n.status, reason: n.reason ?? null,
        updated_at: ahora, ...(n.title ? { title: n.title, body: n.body } : {}),
        ...(n.status === "sent" ? { sent_at: ahora } : {}),
      }, { onConflict: "user_id,original_transaction_id" }));
    },
    claim: async (c: any, expMs: number) => {
      must(await admin.from("trial_notices").upsert({ ...fila(c), expires_at: new Date(expMs).toISOString() },
        { onConflict: "user_id,original_transaction_id", ignoreDuplicates: true }));
      const d = must(await admin.from("trial_notices")
        .update({ status: "sending", attempts: 1, updated_at: new Date().toISOString() })
        .eq("user_id", c.user_id).eq("original_transaction_id", c.original_transaction_id)
        .eq("status", "pending").select("id")) as any[];
      return d.length === 1;
    },
    push: async (k: any, t: any, expMs: number) => {
      const r = await enviarConFallback({
        token: k.token, environment: k.environment, titulo: t.titulo, cuerpo: t.cuerpo,
        deeplink: "portiv://prueba", collapseId: "fin-prueba",
        // Con el teléfono apagado, Apple lo guarda hasta que ya no sirva de nada.
        caducaMs: Math.max(expMs - 24 * H, Date.now() + H),
      });
      if (!r.ok && r.borrarToken) await borrarToken(k.token, r.reason);
      return r.ok ? { ok: true } : { ok: false, reason: r.reason };
    },
  };

  const cuenta: Record<string, number> = {};
  for (const c of (cands ?? []) as any[]) {
    let k: string;
    try { const r = await procesar(c, deps); k = r.reason ? `${r.status}:${r.reason}` : r.status; }
    catch (e) { k = "error"; console.error("[trial-notice]", c.user_id, String(e)); }
    cuenta[k] = (cuenta[k] ?? 0) + 1;
  }
  return json({ revisadas: (cands ?? []).length, ...cuenta });
});
