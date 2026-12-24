// _shared/cancel-ask.ts — aviso «¿Qué pasó?» al cancelar la renovación (24 dic 2026).
// ─────────────────────────────────────────────────────────────────────────────
// La cancelación ocurre en los ajustes de Apple, fuera de Portiv, y la mayoría no vuelve a
// abrir la app. A quien tiene los avisos activados se le manda UNO, que abre la hoja de la
// pregunta (portiv://cancelacion → index.html, window._pvCancelAsk).
//
// Apagado hasta que la versión con la hoja esté en la App Store: en una versión anterior el
// aviso abriría la app sin preguntar nada. Se enciende con CANCEL_ASK_PUSH=true.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { enviarConFallback, borrarToken } from "./push-common.ts";

const ENABLED = (Deno.env.get("CANCEL_ASK_PUSH") ?? "false").toLowerCase() === "true";
const MAX_WAIT_MS = 6000;   // el webhook no puede quedarse esperando a Apple

/** Nunca lanza. Llamar DESPUÉS de registrar el evento en subscription_events. */
export async function askWhyCanceled(admin: SupabaseClient, userId: string, ev: Record<string, any>): Promise<void> {
  if (!ENABLED) return;
  try {
    if (String(ev.cancel_reason ?? "").toUpperCase() !== "UNSUBSCRIBE") return;
    // Uno por suscripción: quien cancela, reactiva y vuelve a cancelar ya lo recibió.
    const otx = String(ev.original_transaction_id ?? "");
    if (!otx) return;
    const { count, error } = await admin
      .from("subscription_events")
      .select("event_id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("type", "CANCELLATION")
      .eq("payload->>original_transaction_id", otx);
    if (error || (count ?? 0) > 1) return;

    const { data } = await admin.from("device_tokens").select("token, environment").eq("user_id", userId);
    const devices = (data ?? []) as { token: string; environment: "sandbox" | "production" }[];
    if (!devices.length) return;

    const envio = Promise.all(devices.map(async (d) => {
      const r = await enviarConFallback({
        token: d.token,
        environment: d.environment,
        titulo: "¿Qué pasó con Portiv Pro?",
        cuerpo: "Cancelaste la renovación. Cuéntanos por qué con un toque: nos ayuda a mejorar.",
        deeplink: "portiv://cancelacion",
        collapseId: "cancelacion",
      });
      if (!r.ok && r.borrarToken) await borrarToken(d.token, r.reason);
    })).catch((e) => console.error("[cancel-ask] envío:", String(e)));
    await Promise.race([envio, new Promise((res) => setTimeout(res, MAX_WAIT_MS))]);
  } catch (e) {
    console.error("[cancel-ask]", userId, String(e));
  }
}
