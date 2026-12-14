/**
 * Hoe vaak de achtergrondronde (sync, rappels, mails, agenda …) draait.
 *  - werkuren (standaard ma–za 7–19 u, Brusselse tijd): elke 5 minuten;
 *  - daarbuiten: elke 30 minuten.
 * Minder rondes = minder verkeer naar de databank. In te stellen met
 * ROUND_MINUTES_WORK, ROUND_MINUTES_QUIET, WORK_HOURS ("7-19") en WORK_DAYS ("1-6", 1 = maandag).
 */
const TZ = 'Europe/Brussels';
const FMT = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', hour: '2-digit', hour12: false });
const DAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const range = (v, def) => {
  const m = String(v || '').match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/);
  return m ? [Number(m[1]), Number(m[2])] : def;
};

function settings(env = process.env) {
  const num = (v, def) => { const n = parseInt(v, 10); return n > 0 ? n : def; };
  return {
    workMinutes: num(env.ROUND_MINUTES_WORK, 5),
    quietMinutes: num(env.ROUND_MINUTES_QUIET, 30),
    hours: range(env.WORK_HOURS, [7, 19]),
    days: range(env.WORK_DAYS, [1, 6]),
  };
}

/** Valt dit moment binnen de werkuren? (pure functie, getest) */
function isWorkTime(date = new Date(), s = settings()) {
  const parts = Object.fromEntries(FMT.formatToParts(date).map((p) => [p.type, p.value]));
  const day = DAYS[parts.weekday];
  const hour = Number(parts.hour) % 24;
  return day >= s.days[0] && day <= s.days[1] && hour >= s.hours[0] && hour < s.hours[1];
}

/** Moet er nu een ronde draaien? (30 s marge, zodat een timer van 5 min niet net te vroeg valt) */
function roundDue(lastAtMs, now = Date.now(), s = settings()) {
  if (!lastAtMs) return true;
  const minutes = isWorkTime(new Date(now), s) ? s.workMinutes : s.quietMinutes;
  return now - lastAtMs >= minutes * 60 * 1000 - 30 * 1000;
}

module.exports = { isWorkTime, roundDue, settings };
