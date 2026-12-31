/**
 * Startscherm van de app: welke afspraak staat nu vooraan? (beslissing 31/12/2026) Pure functies, getest.
 *
 * - Bezig: de afspraak die nu loopt; lopen er meerdere, dan die het laatst begon.
 * - Anders de eerstvolgende. Is de voorziene tijd voorbij, of is de werkbon/het verslag gemaakt (taak: klaar gezet),
 *   dan schuift de volgende vanzelf naar voor. Een vergeten werkbon blijft apart gemeld (missing).
 * - Meerdaags werk komt elke dag terug, ook als er na dag 1 al een werkbon is.
 */
const { nowLocal, reportMissing } = require('../planning/visitTypes');

const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** Eerstvolgend tijdvak van deze afspraak dat nog niet voorbij is; null = voorbij. now = 'YYYY-MM-DD HH:MM'. */
function nextWindow(e, now) {
  const last = e.endDate || e.date; const s = e.start || '00:00'; const t = e.end || '23:59';
  if (last === e.date || t <= s) { // één dag, of doorlopend over de nacht
    return `${last} ${t}` > now ? { day: e.date, from: `${e.date} ${s}`, to: `${last} ${t}` } : null;
  }
  // meerdaags: elke dag hetzelfde venster
  let day = [e.date, now.slice(0, 10)].sort().pop();
  if (`${day} ${t}` <= now) day = addDays(day, 1);
  return day <= last ? { day, from: `${day} ${s}`, to: `${day} ${t}` } : null;
}

const isFinished = (e) => (e.endDate && e.endDate !== e.date ? false : !!(e.visitType === 'taak' ? e.done && e.doneBy : e.report));

/** events = eigen afspraken (aangevuld met visitType/report). Geeft { current, later, missing }. */
function pickNext(events, now = new Date()) {
  const at = nowLocal(now);
  const open = [];
  for (const e of events || []) {
    if (isFinished(e)) continue;
    const w = nextWindow(e, at);
    if (w) open.push({ ...e, day: w.day, from: w.from, running: w.from <= at });
  }
  open.sort((a, b) => (a.running !== b.running ? (a.running ? -1 : 1) : a.running ? b.from.localeCompare(a.from) : a.from.localeCompare(b.from)) || String(a.id).localeCompare(String(b.id)));
  const current = open[0] || null;
  const later = current ? open.slice(1).filter((e) => e.day === current.day).sort((a, b) => a.from.localeCompare(b.from)) : [];
  const missing = (events || []).filter((e) => reportMissing(e, now))
    .sort((a, b) => ((b.endDate || b.date) + (b.end || '')).localeCompare((a.endDate || a.date) + (a.end || '')));
  return { current, later, missing };
}

/** Afspraken per dag vanaf vandaag (meerdaags werk staat op elke dag). Pure functie. */
function byDay(events, from, days) {
  const out = [];
  for (let i = 0; i < days; i += 1) {
    const day = addDays(from, i);
    const items = (events || []).filter((e) => e.date <= day && (e.endDate || e.date) >= day)
      .sort((a, b) => (a.start || '').localeCompare(b.start || '') || String(a.id).localeCompare(String(b.id)));
    if (items.length) out.push({ day, items });
  }
  return out;
}

const usable = (a) => !!(a && a.line_1 && a.city);
const text = (a) => [a.line_1, [a.postal_code, a.city].filter(Boolean).join(' '), a.country && a.country !== 'BE' ? a.country : null].filter(Boolean).join(', ');
/**
 * Adres van de werf: 1) leveradres dat voor dit project ingevuld is, 2) adres van de interventie, 3) hoofdadres van de klant.
 * Een ander leveradres op de klantfiche kan van een ander project zijn: enkel als mogelijkheid tonen.
 */
function siteAddress({ project = null, intervention = null, customer = null } = {}) {
  const list = ((customer && customer.addresses) || []).filter((a) => a && usable(a.address));
  const by = (t) => { const x = list.find((a) => a.type === t); return x ? text(x.address) : null; };
  const own = by('primary') || (customer && usable(customer.primary_address) ? text(customer.primary_address) : null) || by('visiting') || by('invoicing');
  const delivery = by('delivery');
  if (usable(project)) return { address: text(project), source: 'leveradres project', other: null };
  if (intervention) return { address: intervention, source: 'interventie', other: null };
  const address = own || delivery;
  return { address: address || null, source: address ? 'klantfiche' : null, other: delivery && delivery !== address ? delivery : null };
}

module.exports = { pickNext, byDay, nextWindow, siteAddress };
