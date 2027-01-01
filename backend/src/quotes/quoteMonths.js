const { addDaysIso } = require('./quoteHelpers');

const monthOf = (d) => (d == null || isNaN(new Date(d)) ? null : addDaysIso(d, 0).slice(0, 7)); // Belgische datum
const nextMonth = (m) => { const [y, n] = m.split('-').map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`; };

/**
 * Offerte-opvolging per maand, elke gebeurtenis in de maand waarin ze gebeurde:
 *  - followed: offertes die die maand voor het eerst echt opgevolgd werden;
 *  - calls / reached: telefoontjes (zelfde telefoontje op meerdere offertes telt één keer);
 *  - wonCount / wonValue: bestellingen na opvolging, op besteldatum (som = scorebord);
 *  - lostCount: opgevolgde offertes die verloren gingen;
 *  - followedPct: stand van "% offertes opgevolgd" op het einde van de maand.
 * Maanden zonder activiteit staan er ook tussen. Beslissingen zonder datum komen in een rij month = null.
 */
function buildMonths({ firstReal, won, lost, calls, snapshots, now }) {
  const rows = new Map();
  const row = (m) => {
    if (!rows.has(m)) rows.set(m, { month: m, followed: 0, calls: 0, reached: 0, wonCount: 0, wonValue: 0, lostCount: 0, due: null, followedTotal: null, followedPct: null });
    return rows.get(m);
  };
  for (const at of firstReal.values()) row(monthOf(at)).followed += 1;
  for (const c of calls) { const r = row(monthOf(c.at)); r.calls += 1; if (c.reached) r.reached += 1; }
  for (const w of won) { const r = row(monthOf(w.at)); r.wonCount += 1; r.wonValue += Number(w.value) || 0; }
  for (const at of lost) row(monthOf(at)).lostCount += 1;
  const last = monthOf(now);
  row(last);
  const known = [...rows.keys()].filter(Boolean).sort();
  for (let m = known[0]; m < last; m = nextMonth(m)) row(m);
  // snapshots oplopend per dag: de laatste van de maand blijft over
  for (const s of [...snapshots].sort((a, b) => String(a.day).localeCompare(String(b.day)))) {
    const r = rows.get(String(s.day).slice(0, 7));
    if (!r) continue;
    r.due = s.due; r.followedTotal = s.followed;
    r.followedPct = s.due ? Math.round((s.followed / s.due) * 100) : null;
  }
  return [...rows.values()]
    .map((r) => ({ ...r, wonValue: Math.round(r.wonValue * 100) / 100 }))
    .sort((a, b) => String(a.month || '').localeCompare(String(b.month || '')));
}

module.exports = { buildMonths, monthOf };
