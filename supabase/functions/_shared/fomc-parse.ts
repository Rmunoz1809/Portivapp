// Lee la página de calendarios de la Fed (fomccalendars.htm) y devuelve, por año, el día de
// cada DECISIÓN de tasas. Hace falta porque el JSON que usa `fomc-sync` sólo trae los meses
// próximos: en diciembre de 2026 no tenía ni una reunión de 2027, y esta página sí las siete.
//
// Se saltan las filas que no deciden tasas: la reunión de estrategia (26-27 oct 2027), las
// votaciones por escrito, las no programadas y las canceladas.

const MESES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const SIN_DECISION = /strategy meeting|notation vote|unscheduled|cancell?ed/i;

export function reunionesDeHtml(html: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  // [antes, '2027', bloque, '2026', bloque, …]
  const partes = String(html || "").split(/(\d{4})\s+FOMC\s+Meetings/);
  for (let i = 1; i + 1 < partes.length; i += 2) {
    const anio = partes[i];
    const fechas = new Set<string>();
    for (const fila of partes[i + 1].split(/fomc-meeting__month/).slice(1)) {
      // «January», «Apr/May» (la decisión es el último día → el segundo mes).
      const mes = (/^[^>]*>\s*(?:<[^>]+>\s*)*([A-Za-z/]+)/.exec(fila)?.[1] ?? "").split("/").pop() ?? "";
      const dias = /fomc-meeting__date[^>]*>\s*([^<]+)</.exec(fila)?.[1] ?? "";
      if (SIN_DECISION.test(fila.replace(/<[^>]+>/g, " "))) continue;
      const m = MESES[mes.slice(0, 3).toLowerCase()];
      const ns = dias.match(/\d+/g);
      if (!m || !ns?.length) continue;
      const d = +ns[ns.length - 1];
      if (d < 1 || d > 31) continue;
      fechas.add(`${anio}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
    }
    if (fechas.size) out[anio] = [...fechas].sort();
  }
  return out;
}
