/** Korte geheugenregel in de logs, om te zien welke taak het procesgeheugen (rss) doet stijgen. */
function memlog(label) {
  const m = process.memoryUsage();
  const mb = (x) => Math.round((x || 0) / 1048576);
  console.log(`[geheugen] ${label}: rss ${mb(m.rss)} MB · heap ${mb(m.heapUsed)} MB · extern ${mb(m.external)} MB`);
}
module.exports = { memlog };
