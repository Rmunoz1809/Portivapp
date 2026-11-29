// creators-redeem — Edge Function (Deno)
// ─────────────────────────────────────────────────────────────────────────────
// Valida el código de creador que el usuario escribe en el muro de Portiv Pro (29 nov 2026).
//
// Flujo que pidió el dueño: el código SUMA 7 días a la prueba de 14 de Apple (21 días gratis y
// Apple cobra el día 21). Eso solo lo hace Apple canjeando su Offer Code en su propia ventana,
// así que el muro: 1) valida aquí el código, 2) lo copia al portapapeles y 3) abre encima la
// ventana de canje de Apple (StoreKit 2, sin salir de la app; en Mac, la App Store). La
// atribución y la comisión del creador llegan luego por rc-webhook (offer_code del evento).
//
// Aquí NO se dan días ni se atribuye nada: una primera versión daba un promocional de
// RevenueCat, pero no retrasaba el cobro de Apple y la prueba de 14 días seguía disponible
// después (hasta 35 días gratis). Se quitó el mismo día.
//
// POST { code }  (JWT del usuario)
//   → { ok: true, code, creator }
//   → { ok: false, error: 'invalid' | 'already_redeemed' | 'already_pro' | 'already_customer' | 'server' }
//
// Deploy: npx supabase functions deploy creators-redeem --project-ref zblhifszlhdgkhnymwjh --use-api

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(SB_URL, SERVICE, { auth: { persistSession: false } });
const log = (...a: unknown[]) => console.log("[creators-redeem]", ...a);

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

  // Solo valida (p_commit = false): creador activo, un código por cuenta, no es ya Pro, nunca pagó.
  const { data: v, error } = await admin.rpc("creators_redeem_in_app", { p_uid: uid, p_code: code, p_commit: false });
  if (error) { log("validate error", uid, error.message); return jsonResponse(req, { ok: false, error: "server" }); }
  if (!v?.ok) return jsonResponse(req, { ok: false, error: v?.error ?? "invalid" });
  return jsonResponse(req, { ok: true, code: v.code, creator: v.creator });
});
