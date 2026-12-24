// ═══════════════════════════════════════════════════════════════════════════
//  push-calendario-test — que el calendario NO caduque nunca más
//  ───────────────────────────────────────────────────────────────────────────
//  Dos tablas estaban escritas a mano y vencían: los feriados de NYSE (hasta 2027)
//  y las reuniones del FOMC (hasta 2026). La primera se calcula; la segunda la
//  sincroniza `fomc-sync` desde el calendario de la propia Fed.
//
//  Este arnés comprueba las dos mitades:
//    1 · el cálculo de feriados reproduce EXACTAMENTE las listas que estaban
//        escritas a mano para 2026 y 2027, y sigue dando diez días al año
//        coherentes hasta 2040
//    2 · el motor produce eventos de FOMC en cualquier año para el que haya
//        fechas, y sigue en pie cuando no las hay
//
//  Correr:  TZ=America/New_York node supabase/functions/_shared/push-calendario-test.mjs
// ═══════════════════════════════════════════════════════════════════════════
import { feriadosNYSE, macroEventsForDay, macroEventsForWeek, mondayOf, FOMC_2026, FOMC_2027, MACRO_OFICIAL, iso, fromISO } from './push-rank.js';
import { reunionesDeHtml } from './fomc-parse.ts';

let ok = 0, fallos = 0;
const test = (nombre, fn) => {
  try { fn(); ok++; console.log(`  ✓ ${nombre}`); }
  catch (e) { fallos++; console.log(`  ✗ ${nombre}\n      ${e.message}`); }
};
const eq = (a, b, msg) => {
  const A = JSON.stringify(a), B = JSON.stringify(b);
  if (A !== B) throw new Error(`${msg || ''}\n      esperado ${B}\n      obtenido ${A}`);
};

// Las dos listas literales que vivían en push-common.ts antes del 2026-09-22.
const VIEJA_2026 = ['2026-01-01','2026-01-19','2026-02-16','2026-04-03','2026-05-25',
  '2026-06-19','2026-07-03','2026-09-07','2026-11-26','2026-12-25'];
const VIEJA_2027 = ['2027-01-01','2027-01-18','2027-02-15','2027-03-26','2027-05-31',
  '2027-06-18','2027-07-05','2027-09-06','2027-11-25','2027-12-24'];

console.log('\n── Feriados de NYSE, calculados ──');
test('2026 idéntico a la tabla que estaba escrita a mano', () => eq(feriadosNYSE(2026), VIEJA_2026));
test('2027 idéntico a la tabla que estaba escrita a mano', () => eq(feriadosNYSE(2027), VIEJA_2027));

test('2028–2040: diez feriados al año (nueve si Año Nuevo cae sábado), en día hábil', () => {
  for (let a = 2028; a <= 2040; a++) {
    const f = feriadosNYSE(a);
    const sabado = fromISO(`${a}-01-01`).getUTCDay() === 6;
    const esperados = sabado ? 9 : 10;
    if (f.length !== esperados) throw new Error(`${a}: ${f.length} feriados, no ${esperados} — ${f}`);
    for (const d of f) {
      const dow = fromISO(d).getUTCDay();
      if (dow === 0 || dow === 6) throw new Error(`${a}: ${d} cae en fin de semana`);
      if (d.slice(0, 4) !== String(a)) throw new Error(`${a}: ${d} no es de ese año`);
    }
    if (new Set(f).size !== f.length) throw new Error(`${a}: feriados repetidos`);
  }
});

// El 4 de julio y Navidad son los que ejercitan la regla de observancia; Año Nuevo
// es la excepción (NYSE no cierra el viernes anterior cuando el 1 cae sábado).
test('observancia: sábado → viernes, domingo → lunes', () => {
  eq(feriadosNYSE(2026)[6], '2026-07-03', '4 de julio de 2026 cae sábado');
  eq(feriadosNYSE(2027)[6], '2027-07-05', '4 de julio de 2027 cae domingo');
  eq(feriadosNYSE(2027)[9], '2027-12-24', 'Navidad de 2027 cae sábado');
});
test('Año Nuevo en sábado: ni el viernes previo ni el sábado entran', () => {
  // 2028-01-01 cae sábado. NYSE opera el viernes 31 de diciembre de 2027 y ese
  // año se queda con nueve cierres, no diez.
  if (fromISO('2028-01-01').getUTCDay() !== 6) throw new Error('premisa mala: no es sábado');
  const f = feriadosNYSE(2028);
  if (f.includes('2027-12-31')) throw new Error('se coló el 31 de diciembre');
  if (f.includes('2028-01-01')) throw new Error('se coló el sábado 1 de enero');
  eq(f.length, 9);
  eq(f[0], '2028-01-17', 'el primer cierre del año pasa a ser MLK');
});
test('Viernes Santo: 2026-04-03, 2027-03-26, 2030-04-19', () => {
  eq(feriadosNYSE(2026)[3], '2026-04-03');
  eq(feriadosNYSE(2027)[3], '2027-03-26');
  eq(feriadosNYSE(2030)[3], '2030-04-19');
});

console.log('\n── FOMC ──');
test('la lista de respaldo sigue produciendo los 8 eventos de 2026', () => {
  const dec = FOMC_2026.map((x) => x.decision);
  for (const f of dec) {
    const ev = macroEventsForDay(f).filter((e) => e.key === 'FOMC');
    if (ev.length !== 1) throw new Error(`${f}: ${ev.length} eventos FOMC`);
  }
});
test('con fechas de otro año, el motor las usa (no hay 2027 cableado)', () => {
  const futuro = [{ decision: '2031-03-19', minutes: '2031-04-09' }];
  if (macroEventsForDay('2031-03-19').some((e) => e.key === 'FOMC'))
    throw new Error('sin datos no debería haber FOMC en 2031');
  const con = macroEventsForDay('2031-03-19', futuro).filter((e) => e.key === 'FOMC');
  eq(con.length, 1, 'con datos sí debe haberlo');
  eq(macroEventsForDay('2031-04-09', futuro).filter((e) => e.key === 'FOMC_MIN').length, 1);
});
test('un año sin FOMC no rompe el calendario: siguen los demás eventos', () => {
  // El jueves siempre trae jobless claims, haya o no reuniones cargadas.
  const jueves = '2031-03-20';
  if (fromISO(jueves).getUTCDay() !== 4) throw new Error('premisa mala: no es jueves');
  if (!macroEventsForDay(jueves).some((e) => e.key === 'CLAIMS'))
    throw new Error('el calendario se quedó vacío sin FOMC');
});

// Trozo real de fomccalendars.htm (dic-2026), recortado a lo que lee el parser.
const fila = (mes, dias, nota = '') => `<div class="row fomc-meeting"><div class="fomc-meeting__month col-xs-5"><strong>${mes}</strong></div>`
  + `<div class="fomc-meeting__date col-xs-4">${dias}</div><div class="fomc-meeting__minutes"><p>${nota}</p></div></div>`;
const PAGINA = '<h4><a id="1">2027 FOMC Meetings</a></h4>' + [['January','26-27'],['March','16-17*'],['April','27-28'],['June','8-9*'],
  ['July','27-28'],['September','14-15*'],['October','26-27','Monetary Policy Strategy Meeting'],['November','16-17*']].map((x) => fila(...x)).join('')
  + '<h4>2023 FOMC Meetings</h4>' + fila('Jan/Feb','31-1') + fila('August','22 (notation vote)');
test('la página de la Fed: siete decisiones en 2027, sin la reunión de estrategia', () => {
  const r = reunionesDeHtml(PAGINA);
  eq(r['2027'], FOMC_2027.map((x) => x.decision));
  eq(r['2023'], ['2023-02-01'], 'reunión a caballo de dos meses, y sin la votación por escrito');
  eq(reunionesDeHtml('<html>otra cosa</html>'), {}, 'formato desconocido → vacío, no inventa');
});
test('una tabla que sólo trae 2026 se completa con el respaldo de 2027', () => {
  const n = (f) => macroEventsForDay(f, FOMC_2026).filter((e) => e.key === 'FOMC').length;
  eq([n('2026-12-09'), n('2027-01-27'), n('2027-10-27')], [1, 1, 0]);
});

console.log('\n── Datos macro ──');
const semanas = (desde, n) => Array.from({ length: n }, (_, i) =>
  macroEventsForWeek(new Date(mondayOf(fromISO(desde)).getTime() + i * 7 * 86400000))).flat();
test('2027: cada dato sale en su fecha oficial y sólo en ella', () => {
  const ev = semanas('2027-01-04', 52);
  for (const k of Object.keys(MACRO_OFICIAL)) {
    eq(ev.filter((e) => e.key === k).map((e) => e.fecha).sort(), MACRO_OFICIAL[k].filter((f) => f >= '2027'), k);
  }
});
test('ningún dato cae en festivo de NYSE (2025–2035)', () => {
  const malos = semanas('2025-01-06', 570).filter((e) => !/^FOMC/.test(e.key) && feriadosNYSE(+e.fecha.slice(0, 4)).includes(e.fecha));
  eq(malos.map((e) => e.id), []);
});
test('los mensuales salen una vez al mes, también sin fecha oficial (2028–2035)', () => {
  const ev = semanas('2028-01-03', 416);
  for (const k of ['ISM_MFG','ISM_SVC','NFP','ADP','CPI','PPI','RETAIL','CONFBOARD','DURABLE','PCE','MICHIGAN','OPEX']) {
    const n = {}; ev.filter((e) => e.key === k).forEach((e) => { const m = e.fecha.slice(0, 7); n[m] = (n[m] || 0) + 1; });
    const dos = Object.entries(n).filter(([, c]) => c > 1).map(([m]) => m);
    if (dos.length && k !== 'ADP' && k !== 'PPI') throw new Error(`${k} repetido en ${dos.slice(0, 4)}`);
  }
});
test('peticiones de desempleo: jueves, y miércoles cuando el jueves es festivo', () => {
  eq(macroEventsForDay('2027-11-24').filter((e) => e.key === 'CLAIMS').length, 1);
  eq(macroEventsForDay('2027-11-25').length, 0);
});

console.log(fallos === 0 ? `\n✓ ${ok} pasan, 0 fallan` : `\n✗ ${ok} pasan, ${fallos} fallan`);
process.exit(fallos === 0 ? 0 : 1);
