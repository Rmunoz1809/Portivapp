// creators-redeem — Edge Function (Deno)
// ─────────────────────────────────────────────────────────────────────────────
// Canje del código de creador DENTRO de la app (29 nov 2026). El usuario lo escribe en el muro
// de Portiv Pro y nunca sale de la app (antes era una Offer Code de Apple: hoja de Apple o
// App Store). Si el código es válido:
//   1) creators_redeem_in_app(uid, code, false) valida (creador activo, un código por cuenta,
//      no es ya Pro, nunca pagó);
//   2) RevenueCat le da 21 días de «Portiv Pro» promocional (los 14 de la prueba + 7 del código) (llega a la app por el SDK y al
//      servidor por rc-webhook → subscriptions, store 'promotional');
//   3) creators_redeem_in_app(uid, code, true) guarda la atribución al creador para su comisión.
//
// POST { code }  (JWT del usuario)
//   → { ok: true, creator, days, expires_at }
//   → { ok: false, error: 'invalid' | 'already_redeemed' | 'already_pro' | 'already_customer'
//                         | 'grant_failed' | ... }   (siempre 200 salvo sesión / método)
//
// Secrets: RC_SECRET_API_KEY (ya existe, la usan entitlement-sync / _shared/entitlement.ts).
// Deploy: npx supabase functions deploy creators-redeem --project-ref zblhifszlhdgkhnymwjh --use-api

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";
import { ENTITLEMENT_ID } from "../_shared/entitlement.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RC_KEY = Deno.env.get("RC_SECRET_API_KEY") ?? "";
const admin = createClient(SB_URL, SERVICE, { auth: { persistSession: false } });
const DAYS = 21;   // 14 de la prueba + 7 del código (pedido del dueño, 29 nov 2026)
const log = (...a: unknown[]) => console.log("[creators-redeem]", ...a);

async function grantPromo(uid: string, endMs: number): Promise<{ ok: boolean; detail?: string }> {
  if (!RC_KEY) return { ok: false, detail: "RC_SECRET_API_KEY sin configurar" };
  const url = `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(uid)}` +
    `/entitlements/${encodeURIComponent(ENTITLEMENT_ID)}/promotional`;
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${RC_KEY}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ end_time_ms: endMs }),
    });
    if (r.ok) return { ok: true };
    return { ok: false, detail: `http_${r.status} ${(await r.text().catch(() => "")).slice(0, 160)}` };
  } catch (e) {
    return { ok: false, detail: String(e) };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonResponse(req, { ok: false, error: "method_not_allowed" }, 405);

  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return jsonResponse(req, { ok: false, error: "unauthorized" }, 401);
  const { data: u, error: uErr } = await admin.auth.getUser(jwt);
  const uid = u?.user?.id;
  if (uErr || !uid) return jsonResponse(req, { ok: false, error: "unauthorized" }, 401);

  let body: any;
  try { body = await req.json(); } catch { return jsonResponse(req, { ok: false, error: "invalid" }); }
  const code = String(body?.code ?? "").slice(0, 80);

  // 1 · Validar (no escribe nada).
  const { data: v, error: vErr } = await admin.rpc("creators_redeem_in_app", { p_uid: uid, p_code: code, p_commit: false });
  if (vErr) { log("validate error", uid, vErr.message); return jsonResponse(req, { ok: false, error: "server" }); }
  if (!v?.ok) return jsonResponse(req, { ok: false, error: v?.error ?? "invalid" });

  // 2 · 21 días de Portiv Pro en RevenueCat.
  const endMs = Date.now() + DAYS * 86400000;
  const g = await grantPromo(uid, endMs);
  if (!g.ok) { log("grant failed", uid, v.code, g.detail); return jsonResponse(req, { ok: false, error: "grant_failed" }); }

  // 3 · Atribución al creador (para su comisión cuando el usuario pague).
  const { data: c, error: cErr } = await admin.rpc("creators_redeem_in_app", { p_uid: uid, p_code: code, p_commit: true });
  if (cErr || !c?.ok) {
    // El usuario ya tiene sus 21 días; solo se pierde la atribución. Se registra para arreglarla a mano.
    log("ATTRIBUTION FAILED after grant", uid, v.code, cErr?.message ?? c?.error);
  } else {
    log("redeemed", uid, v.code, "attribution", c.attribution_id);
  }
  return jsonResponse(req, { ok: true, creator: v.creator, days: DAYS, expires_at: new Date(endMs).toISOString() });
});
