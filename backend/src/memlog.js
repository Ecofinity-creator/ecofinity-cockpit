/** Korte geheugenregel in de logs, om te zien welke taak het procesgeheugen (rss) doet stijgen. */
const mb = (x) => Math.round((x || 0) / 1048576);
const active = new Map(); // label -> aantal lopende
function memlog(label) {
  const m = process.memoryUsage();
  console.log(`[geheugen] ${label}: rss ${mb(m.rss)} MB · heap ${mb(m.heapUsed)} MB · extern ${mb(m.external)} MB`);
}
/** Markeer een lopende taak/aanvraag; geeft een functie terug om ze af te melden. */
function track(label) {
  active.set(label, (active.get(label) || 0) + 1);
  let done = false;
  return () => { if (done) return; done = true; const n = (active.get(label) || 1) - 1; if (n <= 0) active.delete(label); else active.set(label, n); };
}
/** Elke seconde rss meten; bij een sprong van >30 MB: loggen wat er op dat moment liep. */
function startSampler() {
  let last = process.memoryUsage().rss;
  const t = setInterval(() => {
    const m = process.memoryUsage();
    if (m.rss - last > 30 * 1048576) {
      console.log(`[geheugen] SPRONG +${mb(m.rss - last)} MB -> rss ${mb(m.rss)} MB (heap ${mb(m.heapUsed)}/${mb(m.heapTotal)}, extern ${mb(m.external)}) · bezig: ${[...active.keys()].join(', ') || '—'}`);
    }
    last = m.rss;
  }, 1000);
  t.unref();
}
module.exports = { memlog, track, startSampler };
