/**
 * Keuringsronde: volgorde + uren voor één keuringsdag (pure functies, getest).
 *
 *  - Rijtijden: matrix in minuten (OSRM indien bereikbaar, anders schatting in vogelvlucht).
 *  - Voorkeuren van de klant zijn tijdvensters (zachte grens): te laat aankomen kost veel,
 *    te vroeg = wachten tot het venster opent (kost een beetje: de keurder staat stil).
 *  - Kleine rondes (≤ 8 adressen): alle volgordes proberen. Groter: meerdere startvolgordes +
 *    2-opt / verplaatsen tot er niets meer verbetert.
 */

/** Voorkeur → venster in minuten na middernacht. kind: geen | vm | nm | na | voor | om */
const PREF_KINDS = ['geen', 'vm', 'nm', 'na', 'voor', 'om'];
const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const toHhmm = (m) => `${Math.floor(m / 60)}:${String(Math.round(m) % 60).padStart(2, '0')}`;

function prefWindow(pref) {
  const kind = pref && PREF_KINDS.includes(pref.kind) ? pref.kind : 'geen';
  const t = toMin(pref && pref.time);
  switch (kind) {
    case 'vm': return { from: 0, until: 12 * 60 };
    case 'nm': return { from: 12 * 60 + 30, until: 24 * 60 };
    case 'na': return t == null ? { from: 0, until: 24 * 60 } : { from: t, until: 24 * 60 };
    case 'voor': return t == null ? { from: 0, until: 24 * 60 } : { from: 0, until: t };
    case 'om': return t == null ? { from: 0, until: 24 * 60 } : { from: t - 15, until: t + 15 };
    default: return { from: 0, until: 24 * 60 };
  }
}

function prefLabel(pref) {
  const kind = pref && PREF_KINDS.includes(pref.kind) ? pref.kind : 'geen';
  const t = pref && pref.time ? String(pref.time).replace(/^0/, '') : '';
  return { geen: 'geen voorkeur', vm: 'voormiddag', nm: 'namiddag', na: `niet vóór ${t}`, voor: `ten laatste ${t}`, om: `rond ${t}` }[kind];
}

/** Afstand in km in vogelvlucht. */
function haversineKm(a, b) {
  const R = 6371; const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat); const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Schatting zonder routeplanner: weg ≈ 1,3 × vogelvlucht, gemiddeld 55 km/u + 3 min parkeren/vertrekken. */
function estimateMatrix(points) {
  const n = points.length;
  const min = []; const km = [];
  for (let i = 0; i < n; i += 1) {
    min.push([]); km.push([]);
    for (let j = 0; j < n; j += 1) {
      if (i === j) { min[i].push(0); km[i].push(0); continue; }
      const d = haversineKm(points[i], points[j]) * 1.3;
      km[i].push(d); min[i].push(d / 55 * 60 + 3);
    }
  }
  return { min, km, source: 'schatting' };
}

/**
 * Uren berekenen voor een vaste volgorde.
 * idx: indexen in de matrix (0 = vertrekpunt indien hasStart), stops[k] hoort bij matrix-index k + offset.
 */
function schedule(order, ctx) {
  const { stops, matrix, startMin, slotMin, round, offset } = ctx;
  let t = startMin; let prev = ctx.hasStart ? 0 : null;
  let drive = 0; let km = 0; let late = 0; let wait = 0; let over = 0;
  const times = [];
  order.forEach((s, k) => {
    const mi = s + offset;
    if (prev != null && (k > 0 || ctx.hasStart)) {
      const d = matrix.min[prev][mi];
      drive += d; km += matrix.km[prev][mi];
      if (k > 0) t += d; // eerste adres: de dag start op dat uur (rijtijd ervoor telt niet mee in de klok)
    }
    t = Math.ceil(t / round) * round;
    const w = stops[s].window;
    if (t < w.from) { wait += w.from - t; t = Math.ceil(w.from / round) * round; }
    if (t > w.until) late += t - w.until;
    if (ctx.lastMin != null && t > ctx.lastMin) over += t - ctx.lastMin; // laatste keuring van de dag (bv. 14.30)
    times.push(t);
    t += slotMin;
    prev = mi;
  });
  if (ctx.hasStart && ctx.returnHome && prev != null && order.length) { drive += matrix.min[prev][0]; km += matrix.km[prev][0]; }
  return { times, drive, km, late, wait, over, end: t, cost: drive + 0.3 * wait + 20 * late + 500 * over };
}

function permutations(n) {
  const out = []; const a = [...Array(n).keys()];
  const rec = (k) => {
    if (k === n) { out.push(a.slice()); return; }
    for (let i = k; i < n; i += 1) { [a[k], a[i]] = [a[i], a[k]]; rec(k + 1); [a[k], a[i]] = [a[i], a[k]]; }
  };
  rec(0);
  return out;
}

function localSearch(start, ctx) {
  let best = start.slice(); let bestCost = schedule(best, ctx).cost;
  let improved = true;
  while (improved) {
    improved = false;
    const n = best.length;
    // 2-opt: stuk omkeren
    for (let i = 0; i < n - 1 && !improved; i += 1) {
      for (let j = i + 1; j < n && !improved; j += 1) {
        const c = best.slice(0, i).concat(best.slice(i, j + 1).reverse(), best.slice(j + 1));
        const cost = schedule(c, ctx).cost;
        if (cost < bestCost - 1e-6) { best = c; bestCost = cost; improved = true; }
      }
    }
    // één adres verplaatsen
    for (let i = 0; i < n && !improved; i += 1) {
      for (let j = 0; j < n && !improved; j += 1) {
        if (i === j) continue;
        const c = best.slice(); const [x] = c.splice(i, 1); c.splice(j, 0, x);
        const cost = schedule(c, ctx).cost;
        if (cost < bestCost - 1e-6) { best = c; bestCost = cost; improved = true; }
      }
    }
  }
  return { order: best, cost: bestCost };
}

/**
 * @param {object} p
 *   stops: [{ id, pref:{kind,time}, fixedTime? }]   (fixedTime 'HH:MM' = vast uur, telt als venster ±0)
 *   matrix: { min[][], km[][], source }  — met vertrekpunt op index 0 als hasStart
 *   hasStart, returnHome, startTime 'HH:MM', slotMinutes, roundMinutes
 */
function planRound({ stops, matrix, hasStart = false, returnHome = true, startTime = '08:30', slotMinutes = 45, roundMinutes = 15, lastTime = null }) {
  if (!stops.length) return { order: [], km: 0, driveMinutes: 0, lateMinutes: 0, source: matrix.source };
  const ctx = {
    stops: stops.map((s) => {
      const fx = toMin(s.fixedTime);
      return { ...s, window: fx != null ? { from: fx, until: fx } : prefWindow(s.pref) };
    }),
    matrix, hasStart, returnHome, offset: hasStart ? 1 : 0,
    startMin: toMin(startTime) ?? 8 * 60 + 30, slotMin: Math.max(10, Number(slotMinutes) || 45), round: Math.max(1, Number(roundMinutes) || 15),
    lastMin: toMin(lastTime),
  };
  const n = stops.length;
  let best = null;
  if (n <= 8) {
    for (const perm of permutations(n)) {
      const c = schedule(perm, ctx).cost;
      if (!best || c < best.cost - 1e-9) best = { order: perm, cost: c };
    }
  } else {
    // startvolgordes: volgens venster, dichtstbijzijnde buur, en enkele vaste "willekeurige" schudden
    const byWindow = [...Array(n).keys()].sort((a, b) => ctx.stops[a].window.until - ctx.stops[b].window.until || ctx.stops[a].window.from - ctx.stops[b].window.from);
    const nn = []; const left = new Set([...Array(n).keys()]); let cur = hasStart ? 0 : null;
    while (left.size) {
      let pick = null; let pd = Infinity;
      for (const s of left) { const d = cur == null ? 0 : matrix.min[cur][s + ctx.offset]; if (d < pd) { pd = d; pick = s; } }
      nn.push(pick); left.delete(pick); cur = pick + ctx.offset;
    }
    let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const starts = [byWindow, nn];
    for (let k = 0; k < 6; k += 1) { const a = [...Array(n).keys()]; for (let i = n - 1; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } starts.push(a); }
    for (const s of starts) { const r = localSearch(s, ctx); if (!best || r.cost < best.cost) best = r; }
  }
  const sch = schedule(best.order, ctx);
  return {
    order: best.order.map((s, k) => ({ id: stops[s].id, time: toHhmm(sch.times[k]), late: Math.max(0, sch.times[k] - ctx.stops[s].window.until), afterLast: ctx.lastMin != null && sch.times[k] > ctx.lastMin })),
    afterLast: ctx.lastMin == null ? 0 : sch.times.filter((t) => t > ctx.lastMin).length,
    km: Math.round(sch.km * 10) / 10,
    driveMinutes: Math.round(sch.drive),
    lateMinutes: Math.round(sch.late),
    waitMinutes: Math.round(sch.wait),
    endTime: toHhmm(sch.end),
    source: matrix.source,
  };
}

/** Uren herrekenen voor een volgorde die iemand zelf koos (zelfde regels als het voorstel). */
function timesForOrder({ order, stops, matrix, hasStart = false, returnHome = true, startTime, slotMinutes, roundMinutes, lastTime = null }) {
  const idx = order.map((id) => stops.findIndex((s) => s.id === id)).filter((i) => i >= 0);
  const ctx = {
    stops: stops.map((s) => { const fx = toMin(s.fixedTime); return { ...s, window: fx != null ? { from: fx, until: fx } : prefWindow(s.pref) }; }),
    matrix, hasStart, returnHome, offset: hasStart ? 1 : 0,
    startMin: toMin(startTime) ?? 8 * 60 + 30, slotMin: Math.max(10, Number(slotMinutes) || 45), round: Math.max(1, Number(roundMinutes) || 15),
    lastMin: toMin(lastTime),
  };
  const sch = schedule(idx, ctx);
  return { afterLast: ctx.lastMin == null ? 0 : sch.times.filter((t) => t > ctx.lastMin).length, order: idx.map((s, k) => ({ id: stops[s].id, time: toHhmm(sch.times[k]), late: Math.max(0, sch.times[k] - ctx.stops[s].window.until), afterLast: ctx.lastMin != null && sch.times[k] > ctx.lastMin })), km: Math.round(sch.km * 10) / 10, driveMinutes: Math.round(sch.drive), lateMinutes: Math.round(sch.late), endTime: toHhmm(sch.end), source: matrix.source };
}

module.exports = { planRound, timesForOrder, prefWindow, prefLabel, estimateMatrix, haversineKm, PREF_KINDS, toMin, toHhmm };
