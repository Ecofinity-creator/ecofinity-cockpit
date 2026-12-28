/**
 * Facturatie uitstellen per project (bv. "klant wacht op goedkeuring van zijn verbouwlening").
 *  - Zolang het uitstel loopt, staat "factuur aanmaken" bij het doorschuiven standaard UIT.
 *  - Is de datum bereikt, dan krijgt wie het uitstel ingaf één herinneringsmail, en toont de cockpit
 *    welke schijven nog gefactureerd moeten worden ("Factuur nu maken").
 */
const plan = require('./billingPlan');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const FMT_BE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' });
const todayBe = () => FMT_BE_DATE.format(new Date());
const fail = (status, message) => Object.assign(new Error(message), { status });
const dstr = (d) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : (d ? String(d).slice(0, 10) : null));
const fmtBe = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Volgorde van alle fasen, ook de cockpit-fasen (03b, 06a, 06b)
const ORDER = ['01', '02', '03', '03b', '04', '05', '05b', '06', '06a', '06b', '07'];
const rank = (code) => { const i = ORDER.indexOf(code); return i >= 0 ? i : -1; };

/** Schijven waarvan de fase al voorbij is (pure functie, getest). */
function passedInstallments(scheme, currentCode, closed) {
  const list = plan.SCHEMES[scheme] || [];
  const cur = rank(currentCode);
  return list.filter((i) => closed || (cur >= 0 && rank(i.phase) < cur));
}

function validateHold(body) {
  const until = String((body && body.until) || '');
  if (!DATE_RE.test(until) || Number.isNaN(Date.parse(until))) throw fail(400, 'Kies tot wanneer de facturatie uitgesteld wordt.');
  const reason = String((body && body.reason) || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!reason) throw fail(400, 'Geef een reden (bv. wacht op goedkeuring verbouwlening).');
  return { until, reason };
}

/** Uitstel van een projectrij; expired = de datum is bereikt. Zonder uitstel: null. */
function holdOf(row) {
  const until = dstr(row && row.invoice_hold_until);
  return until ? { until, reason: row.invoice_hold_reason || null, by: row.invoice_hold_by || null, expired: until <= todayBe() } : null;
}

/** Reden om GEEN factuur te maken bij het doorschuiven (lopend uitstel, niet bewust genegeerd), of null. */
function holdBlocks(row, despiteHold) {
  const h = holdOf(row);
  if (!h || h.expired || despiteHold === true) return null;
  return `facturatie uitgesteld tot ${fmtBe(h.until)}${h.reason ? ` (${h.reason})` : ''}`;
}

class InvoiceHoldService {
  constructor({ pool, billing, projectsRepo, mailService, cockpitUrl }) {
    this.pool = pool; this.billing = billing; this.projectsRepo = projectsRepo; this.mailService = mailService;
    this.cockpitUrl = cockpitUrl || 'https://ecofinity-creator.github.io/ecofinity-cockpit/';
  }

  async set(projectIds, body, user) {
    const { until, reason } = validateHold(body);
    const ids = [...new Set((projectIds || []).map(String))].filter((id) => /^[A-Za-z0-9-]{1,80}$/.test(id)).slice(0, 20);
    if (!ids.length) throw fail(400, 'Geen project gekozen.');
    const email = user && EMAIL_RE.test(user.email || '') ? user.email : null;
    const r = await this.pool.query(`UPDATE projects SET invoice_hold_until = $2, invoice_hold_reason = $3, invoice_hold_by = $4,
      invoice_hold_email = $5, invoice_hold_reminded_at = NULL WHERE project_id = ANY($1) RETURNING project_id`,
    [ids, until, reason, (user && user.name) || null, email]);
    console.log(`[facturatie] uitgesteld tot ${until} voor ${r.rows.length} project(en) (${(user && user.name) || 'onbekend'}): ${reason}`);
    return { ok: true, until, reason, projectIds: r.rows.map((x) => x.project_id) };
  }

  async clear(projectId, user) {
    await this.pool.query(`UPDATE projects SET invoice_hold_until = NULL, invoice_hold_reason = NULL, invoice_hold_by = NULL,
      invoice_hold_email = NULL, invoice_hold_reminded_at = NULL WHERE project_id = $1`, [String(projectId)]);
    console.log(`[facturatie] uitstel opgeheven voor ${projectId} (${(user && user.name) || 'onbekend'})`);
    return { ok: true };
  }

  /** Schijven waarvan de fase voorbij is maar die nog niet via de cockpit gefactureerd werden. */
  /** early: ook de slotfactuur van een project dat op "Uitvoering afgewerkt" (of in keuring) staat, voor de knop op de projectpagina. */
  async pending(projectId, { early = false } = {}) {
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (!row) throw fail(404, 'Project niet gevonden.');
    let scheme = row.local_only ? row.billing_scheme : null;
    if (!row.local_only) {
      // Teamleader-project: schema uit het dealveld / de offerte (zelfde bron als bij het doorschuiven)
      try { const f = await this.billing.getFinancials(row.deal_id); scheme = (f && f.scheme) || plan.DEFAULT_SCHEME; } catch (e) { scheme = plan.DEFAULT_SCHEME; }
    }
    if (!scheme) return { scheme: null, items: [], note: 'Bevestig eerst het facturatieschema van dit project.' };
    // cockpit_phase_code is enkel ingevuld in een cockpitfase (03b, 05b, 06a, 06b), ook bij cockpit-projecten
    const current = row.cockpit_phase_code || row.current_phase_code;
    const passed = passedInstallments(scheme, current, row.closed);
    const rgMode = this.billing.regie ? (await this.billing.regie.state(projectId)).mode : 'vast';
    if (early && rgMode !== 'volledig' && !row.closed && ['06', '06a', '06b'].includes(current)) passed.push(...(plan.SCHEMES[scheme] || []).filter((i) => i.phase === '06' && !passed.some((x) => x.key === i.key)));
    // factuur intussen gewist in Teamleader? dan staat die schijf weer open
    if (this.billing._releaseIfDeletedInTeamleader) for (const i of passed) await this.billing._releaseIfDeletedInTeamleader(projectId, i.key); // eslint-disable-line no-await-in-loop
    const done = new Set((await this.pool.query('SELECT installment FROM cockpit_invoices WHERE project_id = $1', [projectId])).rows.map((r) => r.installment));
    // volledig in regie: één eindfactuur uit de uren, geen aparte schijven
    if (rgMode === 'volledig') return { scheme, items: passed.filter((i) => i.final && !done.has(i.key)).map((i) => ({ key: i.key, phase: i.phase, label: 'Regiewerken: eindfactuur', pct: 1 })), regie: true };
    const items = passed.filter((i) => !done.has(i.key)).map((i) => ({ key: i.key, phase: i.phase, label: i.label, pct: i.pct, ...(i.phase === '06' && ['06', '06a', '06b'].includes(current) ? { early: true } : {}) }));
    if (!items.length) return { scheme, items };
    // manueel in Teamleader gemaakte facturen tellen ook: anders zou dezelfde schijf twee keer gefactureerd worden
    let cov;
    try { cov = await this.billing.coverage(row, scheme); } catch (e) {
      return { scheme, items: [], note: 'De facturen in Teamleader konden niet nagekeken worden. Probeer het straks opnieuw.' };
    }
    return {
      scheme, items: items.filter((i) => !cov.covered.has(i.key)),
      invoiced: items.filter((i) => cov.covered.has(i.key)).map((i) => ({ key: i.key, label: i.label, by: cov.covered.get(i.key) })),
      unclear: cov.unclear,
    };
  }

  /** Openstaande schijven + leveradres voor de projectpagina (afgesloten project: enkel als er nog iets openstaat). */
  async pendingWithAddress(projectId) {
    const pend = await this.pending(projectId, { early: true });
    const row = await this.projectsRepo.getProjectRow(projectId);
    if (pend.items.length || !row.closed) pend.deliveryAddress = await this.billing.deliveryInfo(projectId);
    const last = (plan.SCHEMES[pend.scheme] || []).find((i) => i.final);
    if (last && this.billing.deliveryGuessFor && pend.items.some((i) => i.key === last.key)) {
      try { pend.deliveryDate = { phase: last.phase, ...(await this.billing.deliveryGuessFor(row)) }; } catch (e) { console.warn('[facturatie] leverdatum:', e.message); }
    }
    return pend;
  }

  /** Leveradres vooraf bewaren; het gaat pas naar de klantfiche als er een conceptfactuur gemaakt wordt. */
  async saveAddress(projectId, input, user) {
    if (!(await this.projectsRepo.getProjectRow(projectId))) throw fail(404, 'Project niet gevonden.');
    if (!input) throw fail(400, 'Geen leveradres meegegeven.');
    await this.billing.saveDeliveryChoice(projectId, input, (user && user.name) || null);
    return { ok: true };
  }

  async createNow(projectId, phaseCode, user, deliveryAddress = null, include = [], deliveryDate = null) {
    const pend = await this.pending(projectId, { early: true });
    const dup = (pend.invoiced || []).find((i) => (plan.SCHEMES[pend.scheme] || []).some((x) => x.key === i.key && x.phase === phaseCode));
    if (dup) throw fail(409, 'Deze schijf is al gefactureerd in Teamleader.');
    if (!pend.items.length && pend.note) throw fail(409, pend.note);
    if (!pend.items.some((i) => i.phase === phaseCode)) throw fail(409, 'Deze schijf staat niet (meer) open om te factureren.');
    if (deliveryAddress) await this.billing.saveDeliveryChoice(projectId, deliveryAddress, (user && user.name) || null);
    const r = await this.billing.createDraft(projectId, phaseCode, (user && user.name) || null, { include, deliveryDate });
    if (!r || !r.created) throw fail(409, (r && r.reason) || 'Er werd geen factuur gemaakt.');
    console.log(`[facturatie] ${projectId}: uitgestelde factuur gemaakt (${r.installment.label})`);
    return r;
  }

  /** Herinneringen: uitstel verlopen en nog niet gemeld -> één mail per ingever. */
  async runDue() {
    const rows = (await this.pool.query(`SELECT p.project_id, p.project_title, p.invoice_hold_until, p.invoice_hold_reason, p.invoice_hold_by,
        p.invoice_hold_email, d.customer, d.title AS deal_title
        FROM projects p LEFT JOIN deals d ON d.deal_id = p.deal_id
       WHERE p.invoice_hold_until IS NOT NULL AND p.invoice_hold_until <= $1 AND p.invoice_hold_reminded_at IS NULL`, [todayBe()])).rows;
    if (!rows.length) return { sent: 0 };
    const byEmail = new Map();
    for (const r of rows) { const k = r.invoice_hold_email || ''; if (!byEmail.has(k)) byEmail.set(k, []); byEmail.get(k).push(r); }
    let sent = 0;
    for (const [email, list] of byEmail) {
      if (email && this.mailService && this.mailService.configured) {
        const items = list.map((r) => `<li><b>${esc(r.customer || 'Onbekende klant')}</b> — ${esc(r.project_title || r.deal_title || '')}<br>
          uitgesteld tot ${fmtBe(dstr(r.invoice_hold_until))}: ${esc(r.invoice_hold_reason)}</li>`).join('');
        const html = `<p>Hallo${list[0].invoice_hold_by ? ' ' + esc(String(list[0].invoice_hold_by).split(' ')[0]) : ''},</p>
          <p>Het uitstel van de facturatie is verlopen voor:</p><ul>${items}</ul>
          <p>Kijk na of er gefactureerd mag worden. Op de projectpagina in de cockpit staat welke facturen nog open staan, met een knop "Factuur nu maken". Is er meer tijd nodig, verleng dan het uitstel.</p>
          <p><a href="${esc(this.cockpitUrl)}">Cockpit openen</a></p>`;
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.mailService.mailer.send({ to: [email], subject: `Herinnering: facturatie uitgesteld tot ${fmtBe(dstr(list[0].invoice_hold_until))} — ${list.map((r) => r.customer).filter(Boolean)[0] || 'project'}`, html });
          sent += 1;
        } catch (err) { console.warn('[facturatie] herinnering mislukt:', err.message); continue; }
      }
      // ook zonder mail als "gemeld" markeren: de cockpit toont het verlopen uitstel zelf
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query('UPDATE projects SET invoice_hold_reminded_at = now() WHERE project_id = ANY($1)', [list.map((r) => r.project_id)]);
    }
    return { sent };
  }
}

module.exports = { InvoiceHoldService, holdOf, holdBlocks, passedInstallments, validateHold, rank };
