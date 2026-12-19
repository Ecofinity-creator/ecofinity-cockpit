/**
 * Werfrisicoanalyse (LMRA — Last Minute Risk Analysis), ingevuld door de ploeg in de app bij aankomst.
 *
 * - Checklist (vragen per blok, STOP of Maatregel) staat in settings ('lmra_checklist', met versie);
 *   standaard = de lijst die Steven nakeek (doc "Checklist werfrisicoanalyse (LMRA)").
 * - Eén analyse per werf/ploeg: antwoorden, maatregelen, foto's, aanwezigen + handtekening per persoon.
 * - Bewaren: tabel site_assessments (+ foto's via PhotoService, soort 'risico'),
 *   PDF in het projectdossier op SharePoint (submap "Veiligheid"), notitie op de deal in Teamleader.
 * - Resultaat (berekend op de server): ok | measures | stop.
 */
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const Sig = require('../mail/mailSignature');
const T = require('../mail/mailTemplates');

const SETTINGS_KEY = 'lmra_checklist';
const TZ = 'Europe/Brussels';
const FMT_DT = new Intl.DateTimeFormat('nl-BE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const FMT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const RESULT_LABEL = { ok: 'Veilig, start', measures: 'Start met maatregelen', stop: 'STOP – niet starten' };
const MAX_PHOTOS = 8;
const escHtml = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const REMINDER_AFTER_HOURS = 2; // herinnering als er zoveel uur na de start nog geen analyse is
const MAX_PHOTO_BYTES = 1.5 * 1024 * 1024;
const MAX_SIG_BYTES = 200 * 1024;

const q = (id, block, text, stop) => ({ id, block, text, stop, active: true });
const DEFAULT_CHECKLIST = {
  version: 1,
  blocks: [
    { key: 'algemeen', label: 'Algemeen', always: true, types: [] },
    { key: 'pv', label: 'Zonnepanelen en dakwerk', always: false, types: ['pv'] },
    { key: 'wp', label: 'Warmtepomp, airco en verwarming', always: false, types: ['wp', 'wplw', 'wpll', 'boiler', 'verw', 'sanitair'] },
    { key: 'elek', label: 'Elektriciteit, thuisbatterij en laadpaal', always: false, types: ['elek', 'bat', 'laad'] },
  ],
  questions: [
    q('A1', 'algemeen', 'Iedereen voelt zich fit en in staat om veilig te werken (geen alcohol, medicatie of grote vermoeidheid)?', true),
    q('A2', 'algemeen', 'Iedereen draagt de juiste PBM: veiligheidsschoenen, werkkledij, handschoenen; helm en bril waar nodig?', true),
    q('A3', 'algemeen', 'De klant of een verantwoordelijke ter plaatse weet dat we starten en waar we werken?', false),
    q('A4', 'algemeen', 'De werkzone is vrij, ordelijk en afgebakend; kinderen, huisdieren en derden blijven buiten de zone?', false),
    q('A5', 'algemeen', 'Er is een veilige toegang en parkeerplaats; de bestelwagen staat niet in de weg en is zichtbaar?', false),
    q('A6', 'algemeen', 'EHBO-kit en blustoestel zijn in de wagen en iedereen weet waar?', false),
    q('A7', 'algemeen', 'Gereedschap, ladders en verlengkabels zijn in goede staat (gekeurd, geen beschadigde kabels)?', true),
    q('A8', 'algemeen', 'Het weer laat het werk veilig toe (geen onweer, storm, ijzel of hevige regen bij buitenwerk)?', true),
    q('A9', 'algemeen', 'Gevaren op de werf zijn gekend en besproken (asbestverdacht materiaal, kelders, putten, nutsleidingen, zwakke vloeren)?', true),
    q('A10', 'algemeen', 'Zware of grote stukken kunnen veilig verplaatst worden (met hulpmiddel of met twee)?', false),
    q('A11', 'algemeen', 'Er is gsm-bereik of een andere manier om hulp te roepen?', false),
    q('P1', 'pv', 'Collectieve valbeveiliging is geplaatst (randbeveiliging, steiger of hoogwerker) of iedereen werkt aangelijnd aan een gekeurd ankerpunt?', true),
    q('P2', 'pv', 'De ladder staat stabiel, vastgemaakt en steekt minstens 1 m boven de dakrand uit?', true),
    q('P3', 'pv', 'De wind is beperkt genoeg om panelen veilig te hanteren (indicatie: geen windstoten boven 50 km/u)?', true),
    q('P4', 'pv', 'Het dak is droog en niet glad (geen ijzel, mos of nat leien dak)?', true),
    q('P5', 'pv', 'Het dak is draagkrachtig; breekbare delen (lichtkoepels, golfplaten, eterniet) zijn afgedekt of afgeschermd?', true),
    q('P6', 'pv', 'De zone onder het dak is afgebakend tegen vallende voorwerpen?', false),
    q('P7', 'pv', 'Panelen en materiaal worden veilig naar boven gebracht (ladderlift, hoogwerker of met twee)?', false),
    q('P8', 'pv', 'Panelen worden zo lang mogelijk afgedekt of niet aangesloten (panelen staan onder spanning zodra er licht op valt)?', false),
    q('P9', 'pv', 'Bij een omvormerwissel: AC- en DC-zijde zijn uitgeschakeld en spanningsloos gemeten?', true),
    q('W1', 'wp', 'Het buitentoestel en zware onderdelen worden met hulpmiddel of met voldoende mensen verplaatst (steekkar, kraan, minstens twee)?', false),
    q('W2', 'wp', 'De opstelplaats van het buitentoestel is stabiel en draagkrachtig (sokkel, muurbeugels, plat dak)?', true),
    q('W3', 'wp', 'Werken met koudemiddel gebeurt door een gecertificeerde technieker met de juiste uitrusting (F-gassen)?', true),
    q('W4', 'wp', 'Bij solderen of branden: blustoestel binnen handbereik, brandbare materialen weg, branddetectie of klant verwittigd?', true),
    q('W5', 'wp', 'Er wordt veilig geboord: muren en vloeren gecontroleerd op leidingen en kabels?', false),
    q('W6', 'wp', 'Bij werken aan de cv of het sanitair: water afgesloten, systeem drukloos en afgekoeld?', true),
    q('W7', 'wp', 'Bij werken aan de gasinstallatie (bv. oude ketel afkoppelen): gas afgesloten, gecontroleerd op lekken, ruimte verlucht?', true),
    q('W8', 'wp', 'Werken in kruipruimte, kelder of zolder: voldoende licht, ventilatie en een veilige vluchtweg?', false),
    q('E1', 'elek', 'Er wordt spanningsloos gewerkt volgens de 5 regels: uitschakelen, vergrendelen, spanningsloos meten, aarden waar nodig, afschermen van naburige delen?', true),
    q('E2', 'elek', 'De automaat of hoofdschakelaar is vergrendeld of gelabeld zodat niemand hem terug inschakelt?', true),
    q('E3', 'elek', 'Wie aan de elektrische installatie werkt, heeft de vereiste bevoegdheid (BA4/BA5)?', true),
    q('E4', 'elek', 'De spanningstester is gecontroleerd op een gekende spanningsbron vóór en na het meten?', false),
    q('E5', 'elek', 'Het verdeelbord is vrij toegankelijk en de werkplek is droog?', false),
    q('E6', 'elek', 'Batterijmodules worden volgens de fabrikant behandeld: niet kortsluiten, geïsoleerd gereedschap, beschadigde modules niet gebruiken?', true),
    q('E7', 'elek', 'Bij een batterij: plaatsing volgens de fabrikant (ventilatie, afstand tot brandbare materialen, geen vochtige ruimte)?', false),
    q('E8', 'elek', 'Bij een laadpaal: graafwerk of doorboringen gebeuren zonder risico op nutsleidingen (KLIP-plan of klant bevraagd)?', false),
  ],
};

const fail = (status, message) => Object.assign(new Error(message), { status });
const normPerson = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
const text = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);

/** Blokken die standaard aan staan voor deze projecttypes. Pure functie. */
function suggestedBlocks(checklist, typeKeys) {
  return checklist.blocks.filter((b) => b.always || (b.types || []).some((t) => typeKeys.includes(t))).map((b) => b.key);
}

/**
 * Antwoorden nakijken en resultaat bepalen. Pure functie (getest).
 * answers: { [questionId]: { answer: 'ja'|'nee'|'nvt', measure?, resolved? } }
 *  - Nee bij een Maatregel-vraag: maatregel verplicht.
 *  - Nee bij een STOP-vraag: ofwel maatregel + resolved=true (risico weggenomen), ofwel STOP.
 */
function evaluate(checklist, blocks, answers) {
  const active = checklist.questions.filter((x) => x.active && blocks.includes(x.block));
  if (!active.length) throw fail(400, 'Geen vragen voor deze analyse.');
  const rows = [];
  let result = 'ok';
  for (const qu of active) {
    const a = (answers && answers[qu.id]) || {};
    const answer = ['ja', 'nee', 'nvt'].includes(a.answer) ? a.answer : null;
    if (!answer) throw fail(400, `Vraag ${qu.id} is nog niet beantwoord.`);
    const measure = text(a.measure, 500);
    let resolved = null;
    if (answer === 'nee') {
      if (qu.stop) {
        resolved = a.resolved === true;
        if (resolved && !measure) throw fail(400, `Vraag ${qu.id}: beschrijf de maatregel die het risico wegneemt.`);
        if (!resolved) result = 'stop';
        else if (result === 'ok') result = 'measures';
      } else {
        if (!measure) throw fail(400, `Vraag ${qu.id}: vul een maatregel in.`);
        if (result === 'ok') result = 'measures';
      }
    }
    rows.push({ id: qu.id, block: qu.block, text: qu.text, stop: qu.stop, answer, measure, resolved });
  }
  return { result, rows };
}

function dataUrlToBuffer(v, maxBytes, label) {
  const m = String(v || '').match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw fail(400, `Ongeldige afbeelding (${label}).`);
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > maxBytes) throw fail(413, `Afbeelding te groot (${label}).`);
  return buf;
}

const LOGO_PATH = path.join(__dirname, '..', 'mail', 'assets', 'ecofinity-logo.png');
let logoCache;
function pdfLogo() {
  if (logoCache === undefined) { try { logoCache = fs.readFileSync(LOGO_PATH); } catch (e) { logoCache = null; } }
  return logoCache;
}

/** Huisstijl: logo bovenaan, oranje lijn + bedrijfsgegevens + paginanummer onderaan (op elke pagina). */
function decoratePages(doc, company, title) {
  const logo = pdfLogo();
  const range = doc.bufferedPageRange();
  const W = doc.page.width; const H = doc.page.height;
  const contact = [company.phone, company.email, company.website].filter(Boolean).join('  ·  ');
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // anders maakt tekst in de voet een nieuwe pagina
    if (logo) { try { doc.image(logo, 40, 26, { fit: [120, 52] }); } catch (e) { /* geen logo */ } }
    else doc.fontSize(16).fillColor('#6BA82E').text('Ecofinity', 40, 40, { lineBreak: false });
    doc.fontSize(8.5).fillColor('#888888').text(title, W - 260, 50, { width: 220, align: 'right', lineBreak: false });
    doc.moveTo(40, 86).lineTo(W - 40, 86).lineWidth(0.5).strokeColor('#dddddd').stroke();
    doc.moveTo(40, H - 58).lineTo(W - 40, H - 58).lineWidth(1).strokeColor('#F7941D').stroke();
    if (company.address) doc.fontSize(8).fillColor('#555555').text(company.address, 40, H - 50, { width: W - 140, lineBreak: false });
    if (contact) doc.fontSize(8).fillColor('#555555').text(contact, 40, H - 38, { width: W - 140, lineBreak: false });
    doc.fontSize(8).fillColor('#888888').text(`Pagina ${i - range.start + 1} van ${range.count}`, W - 140, H - 50, { width: 100, align: 'right', lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
}

/** PDF-rapport (Buffer). */
function buildPdf(a, { checklist, photos = [], company = null }) {
  return new Promise((resolve, reject) => {
    const comp = Sig.normalizeSignature(company);
    const doc = new PDFDocument({ size: 'A4', bufferPages: true, margins: { top: 104, bottom: 76, left: 40, right: 40 }, info: { Title: `LMRA ${a.customer || ''}`, Author: 'Ecofinity BV' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const green = '#3f8f1f'; const orange = '#c2780c'; const red = '#b3261e'; const grey = '#666666';
    const color = a.result === 'stop' ? red : a.result === 'measures' ? orange : green;
    doc.fontSize(18).fillColor('#5a9a23').text('Laatste-minuut-risicoanalyse (LMRA)');
    doc.moveDown(0.8).fillColor('#222').fontSize(11);
    doc.text(`Klant: ${a.customer || '-'}`);
    doc.text(`Project: ${a.project_title || '-'}`);
    doc.text(`Datum en uur: ${FMT_DT.format(new Date(a.performed_at))}`);
    doc.text(`Ingevuld door: ${a.created_by || '-'}`);
    doc.text(`Ploeg: ${(a.team || []).map((t) => t.name).join(', ') || '-'}`);
    doc.moveDown(0.5).fontSize(14).fillColor(color).text(`Resultaat: ${RESULT_LABEL[a.result]}`);
    doc.moveDown(0.6);
    const labels = { ja: 'Ja', nee: 'Nee', nvt: 'n.v.t.' };
    for (const b of checklist.blocks.filter((x) => (a.blocks || []).includes(x.key))) {
      const rows = (a.answers || []).filter((r) => r.block === b.key);
      if (!rows.length) continue;
      doc.moveDown(0.4).fontSize(12).fillColor('#222').text(b.label, { underline: true });
      doc.moveDown(0.2);
      for (const r of rows) {
        if (doc.y > 730) doc.addPage();
        const ans = labels[r.answer];
        const ansColor = r.answer === 'nee' ? (r.stop && !r.resolved ? red : orange) : r.answer === 'ja' ? green : grey;
        const y = doc.y;
        doc.fontSize(9).fillColor(grey).text(`${r.id}${r.stop ? ' (STOP)' : ''}`, 40, y, { width: 55 });
        doc.fillColor('#222').text(r.text, 95, y, { width: 390 });
        const yEnd = doc.y;
        doc.fillColor(ansColor).text(ans, 495, y, { width: 60, align: 'right' });
        doc.y = Math.max(yEnd, doc.y);
        if (r.answer === 'nee') {
          doc.fillColor(ansColor).text(`${r.stop ? (r.resolved ? 'Risico weggenomen: ' : 'NIET OPGELOST: ') : 'Maatregel: '}${r.measure || '-'}`, 95, doc.y, { width: 460 });
        }
        doc.x = 40; doc.moveDown(0.25);
      }
    }
    if (photos.length) {
      doc.addPage().fontSize(12).fillColor('#222').text("Foto's", { underline: true }).moveDown(0.4);
      for (const p of photos) {
        if (doc.y > 530) doc.addPage();
        try { doc.image(p.buffer, { fit: [250, 190] }); } catch (e) { doc.fontSize(9).text('(foto kon niet getoond worden)'); }
        doc.fontSize(9).fillColor(grey).text(p.caption || '', { width: 460 }).moveDown(0.5).fillColor('#222');
      }
    }
    if (doc.y > 580) doc.addPage();
    doc.moveDown(0.8).fontSize(12).fillColor('#222').text('Aanwezigen en handtekeningen', 40, doc.y, { underline: true }).moveDown(0.4);
    for (const s of a.signatures || []) {
      if (doc.y > 680) doc.addPage();
      const y = doc.y;
      doc.fontSize(10).fillColor('#222').text(s.name, 40, y + 20, { width: 180 });
      doc.fontSize(8).fillColor(grey).text(s.at ? FMT_DT.format(new Date(s.at)) : '', 40, y + 34, { width: 180 });
      try { doc.image(Buffer.from(String(s.png).split(',')[1] || '', 'base64'), 230, y, { fit: [200, 60] }); } catch (e) { /* lege handtekening */ }
      doc.y = y + 70; doc.x = 40;
    }
    decoratePages(doc, comp, `LMRA · ${a.customer || ''}`);
    doc.end();
  });
}

class LmraService {
  constructor({ pool, documents = null, photos = null, notes = null, client = null, mailService = null, appUrl = null }) {
    this.pool = pool;
    this.mailService = mailService; // herinnering "risicoanalyse vergeten?"
    this.appUrl = appUrl || 'https://ecofinity-creator.github.io/ecofinity-cockpit/app/';
    this.client = client; // Teamleader: gebruikers (wie is de aangemelde medewerker in de agenda)
    this.documents = documents; // DocumentService (projectdossier SharePoint)
    this.photos = photos; // PhotoService (soort 'risico')
    this.notes = notes; // { addDealNote(dealId, text) }
  }

  async getChecklist() {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]).catch(() => ({ rows: [] }));
    const v = r.rows[0] && r.rows[0].value;
    return v && Array.isArray(v.questions) && Array.isArray(v.blocks) ? v : DEFAULT_CHECKLIST;
  }

  /** Checklist bewaren (Instellingen). Nieuwe versie; oude analyses houden hun eigen tekst. */
  async saveChecklist(b) {
    const cur = await this.getChecklist();
    const blocks = cur.blocks; // blokken zelf liggen vast (koppeling met projecttypes)
    const keys = blocks.map((x) => x.key);
    const seen = new Set();
    const questions = (Array.isArray(b.questions) ? b.questions : []).slice(0, 120).map((x, i) => {
      const id = text(x.id, 12) || `X${i + 1}`;
      if (!/^[A-Za-z0-9_-]{1,12}$/.test(id) || seen.has(id)) throw fail(400, `Ongeldige of dubbele vraagcode: ${id}.`);
      seen.add(id);
      if (!keys.includes(x.block)) throw fail(400, `Onbekend blok bij ${id}.`);
      const t = text(x.text, 400);
      if (!t) throw fail(400, `Vraag ${id} heeft geen tekst.`);
      return { id, block: x.block, text: t, stop: !!x.stop, active: x.active !== false };
    });
    if (!questions.some((x) => x.active)) throw fail(400, 'Minstens één actieve vraag nodig.');
    const next = { version: (Number(cur.version) || 1) + 1, blocks, questions, savedAt: new Date().toISOString(), savedBy: text(b.author, 80) };
    await this.pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [SETTINGS_KEY, JSON.stringify(next)]);
    return next;
  }

  /** Teamleader-gebruiker die bij de aangemelde gebruiker hoort (op e-mail, anders op naam). 1 uur gecachet. */
  async _tlUser(user) {
    if (!user || !this.client) return null;
    if (!this._tlUsers || Date.now() - this._tlUsers.at > 3600 * 1000) {
      try {
        const list = await this.client.listAll('users', { maxPages: 5 });
        this._tlUsers = { at: Date.now(), list: list.map((u) => ({ id: u.id, email: String(u.email || '').toLowerCase(), name: [u.first_name, u.last_name].filter(Boolean).join(' ') })) };
      } catch (e) { this._tlUsers = { at: Date.now(), list: [] }; }
    }
    const email = String(user.email || '').toLowerCase();
    return this._tlUsers.list.find((u) => email && u.email === email)
      || this._tlUsers.list.find((u) => normPerson(u.name) && normPerson(u.name) === normPerson(user.name)) || null;
  }

  /**
   * Projecten voor de keuzelijst.
   *  - zonder zoekterm: uitvoeringen gisteren/vandaag/morgen, opgesplitst in
   *    mine (de aangemelde medewerker staat ingepland) en others (de rest);
   *  - met zoekterm: lopende projecten van die klant/dat project (others).
   */
  async projects({ search = null, user = null } = {}) {
    const checklist = await this.getChecklist();
    const today = FMT_DAY.format(new Date());
    const s = text(search, 80);
    const r = await this.pool.query(
      `SELECT p.project_id, p.project_title, p.deal_id, d.customer, d.title AS deal_title,
              i.install_date, i.start_time, i.team_label, a.user_ids, a.user_names, a.install_date AS ap_date, a.start_time AS ap_start
       FROM projects p JOIN deals d ON d.deal_id = p.deal_id
       LEFT JOIN project_installations i ON i.project_id = p.project_id
       LEFT JOIN project_appointments a ON a.project_id = p.project_id
       WHERE COALESCE(p.closed, FALSE) = FALSE
         AND ${s ? '(d.customer ILIKE $2 OR p.project_title ILIKE $2 OR d.title ILIKE $2)' : 'COALESCE(a.install_date, i.install_date) BETWEEN ($1::date - 1) AND ($1::date + 1)'}
       ORDER BY ${s ? 'd.customer' : 'abs(COALESCE(a.install_date, i.install_date) - $1::date), COALESCE(a.start_time, i.start_time) NULLS LAST'} LIMIT 40`,
      s ? [today, `%${s.replace(/[%_]/g, '')}%`] : [today]);
    const me = await this._tlUser(user);
    const myName = normPerson(me ? me.name : user && user.name);
    const items = r.rows.map((x) => {
      const types = T.typeKeysFor(x.project_title, x.deal_title);
      const date = x.ap_date || x.install_date;
      const start = x.ap_start || x.start_time;
      const users = x.user_names || x.team_label || null;
      const mine = !!((me && Array.isArray(x.user_ids) && x.user_ids.includes(me.id))
        || (myName && String(users || '').split(',').map(normPerson).includes(myName)));
      return {
        projectId: x.project_id, dealId: x.deal_id, customer: x.customer, title: x.project_title || x.deal_title,
        installDate: date ? FMT_DAY.format(new Date(date)) : null, start: start ? String(start).slice(0, 5) : null,
        users, typeKeys: types, blocks: suggestedBlocks(checklist, types), mine,
      };
    });
    return s ? { mine: [], others: items } : { mine: items.filter((x) => x.mine), others: items.filter((x) => !x.mine) };
  }

  /**
   * Werf voor de analyse vanuit een afspraak in de Planning (soort Werk). Werkt ook zonder project
   * (bv. interventie): dan hangt de analyse aan de afspraak en de klant. this.events = WorkOrderService.
   */
  async forEvent(eventId, user = null) {
    if (!this.events) throw fail(503, 'De Planning is nog niet beschikbaar.');
    const ag = this.events.getAgenda && this.events.getAgenda();
    if (ag && ag.assertVisible) await ag.assertVisible(String(eventId || ''), user);
    const item = await this.events._event(eventId);
    const checklist = await this.getChecklist();
    const people = await this.events._people();
    const proj = item.dealId ? (await this.pool.query(
      `SELECT p.project_id, p.project_title, d.title AS deal_title FROM projects p LEFT JOIN deals d ON d.deal_id = p.deal_id
        WHERE p.deal_id = $1 ORDER BY COALESCE(p.closed, FALSE), p.project_id LIMIT 1`, [item.dealId]).catch(() => ({ rows: [] }))).rows[0] : null;
    const types = T.typeKeysFor(proj ? proj.project_title : item.title, proj ? proj.deal_title : item.description);
    const byId = new Map((people || []).map((u) => [String(u.id), u.name]));
    return {
      eventId: item.id, projectId: proj ? proj.project_id : null, dealId: item.dealId || null,
      customer: (item.customer && item.customer.name) || item.title, title: proj ? (proj.project_title || proj.deal_title) : item.title,
      installDate: item.date, start: item.start || null,
      users: (item.userIds || []).map((id) => byId.get(String(id))).filter(Boolean).join(', ') || null,
      typeKeys: types, blocks: suggestedBlocks(checklist, types), mine: true,
    };
  }

  /** Nieuwe analyse (idempotent op clientId: de app verstuurt opnieuw na slechte verbinding). */
  async create(b, user) {
    const clientId = text(b.clientId, 64);
    if (!clientId || !/^[A-Za-z0-9-]{8,64}$/.test(clientId)) throw fail(400, 'Ongeldige analyse (clientId).');
    const existing = (await this.pool.query('SELECT * FROM site_assessments WHERE client_id = $1', [clientId])).rows[0];
    if (existing) return { assessment: existing, duplicate: true };

    const projectId = text(b.projectId, 64);
    const eventId = text(b.eventId, 64);
    let proj = projectId ? (await this.pool.query(
      `SELECT p.project_id, p.project_title, p.deal_id, d.customer, d.title AS deal_title FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = $1`,
      [projectId])).rows[0] : null;
    if (!proj && eventId && this.events) {
      // afspraak zonder project (bv. interventie): klant en deal uit de afspraak
      const w = await this.forEvent(eventId, user);
      proj = { project_id: w.projectId, project_title: w.title, deal_id: w.dealId, customer: w.customer, deal_title: null };
    }
    if (!proj) throw fail(404, 'Project niet gevonden.');
    const checklist = await this.getChecklist();
    const blocks = [...new Set((Array.isArray(b.blocks) ? b.blocks : []).map(String))].filter((k) => checklist.blocks.some((x) => x.key === k));
    for (const x of checklist.blocks) if (x.always && !blocks.includes(x.key)) blocks.unshift(x.key);
    const { result, rows } = evaluate(checklist, blocks, b.answers || {});

    const team = (Array.isArray(b.team) ? b.team : []).slice(0, 12).map((t) => ({ id: text(t.id, 64), name: text(t.name, 80) })).filter((t) => t.name);
    if (!team.length) throw fail(400, 'Duid aan wie er op de werf aanwezig is.');
    const signatures = (Array.isArray(b.signatures) ? b.signatures : []).slice(0, 12).map((s) => {
      dataUrlToBuffer(s.png, MAX_SIG_BYTES, `handtekening ${s.name}`);
      return { name: text(s.name, 80), png: String(s.png), at: s.at && !isNaN(new Date(s.at)) ? new Date(s.at).toISOString() : new Date().toISOString() };
    });
    const missing = team.filter((t) => !signatures.some((s) => s.name === t.name));
    if (missing.length) throw fail(400, `Handtekening ontbreekt van: ${missing.map((t) => t.name).join(', ')}.`);
    const photos = (Array.isArray(b.photos) ? b.photos : []).slice(0, MAX_PHOTOS).map((p, i) => ({
      questionId: text(p.questionId, 12), caption: text(p.caption, 200), buffer: dataUrlToBuffer(p.data, MAX_PHOTO_BYTES, `foto ${i + 1}`),
    }));
    const performedAt = b.performedAt && !isNaN(new Date(b.performedAt)) && Math.abs(Date.now() - new Date(b.performedAt)) < 7 * 864e5
      ? new Date(b.performedAt).toISOString() : new Date().toISOString();

    const ins = await this.pool.query(
      `INSERT INTO site_assessments (client_id, project_id, deal_id, customer, project_title, checklist_version, blocks, answers, result,
         team, signatures, created_by, performed_at, event_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (client_id) DO NOTHING RETURNING *`,
      [clientId, proj.project_id, proj.deal_id, proj.customer, proj.project_title || proj.deal_title, checklist.version || 1,
        JSON.stringify(blocks), JSON.stringify(rows), result, JSON.stringify(team), JSON.stringify(signatures),
        (user && user.name) || text(b.author, 80), performedAt, eventId]);
    const a = ins.rows[0] || (await this.pool.query('SELECT * FROM site_assessments WHERE client_id = $1', [clientId])).rows[0];
    console.log(`[lmra] #${a.id} ${proj.customer}: ${RESULT_LABEL[result]} (${team.map((t) => t.name).join(', ')})`);
    // foto's, PDF en Teamleader-notitie op de achtergrond; de app moet niet wachten
    this.finish(a.id, { photos, user }).catch((e) => console.error(`[lmra] #${a.id} afwerken mislukt:`, e.message));
    return { assessment: a, duplicate: false };
  }

  /** Foto's bewaren, PDF naar SharePoint, notitie in Teamleader. Ook om opnieuw te proberen. */
  async finish(id, { photos = [], user = null } = {}) {
    const a = (await this.pool.query('SELECT * FROM site_assessments WHERE id = $1', [id])).rows[0];
    if (!a) throw fail(404, 'Analyse niet gevonden.');
    const checklist = await this.getChecklist();
    const errors = [];
    // 1. foto's (eenmalig: bij het aanmaken meegestuurd)
    const pdfPhotos = [];
    for (const p of photos) {
      const caption = `${p.questionId ? `${p.questionId}: ` : ''}${p.caption || ''}`.trim() || null;
      pdfPhotos.push({ buffer: p.buffer, caption });
      if (!this.photos || !this.photos.configured) continue;
      // eslint-disable-next-line no-await-in-loop
      try { await this.photos.upload('risico', a.id, p.buffer, { caption, user }); } catch (e) { errors.push(`foto: ${e.message}`); }
    }
    // 2. PDF in het projectdossier (submap Veiligheid)
    if (!a.pdf_url && !a.project_id) {
      // geen project (bv. interventie): geen projectdossier; de analyse blijft in de cockpit (+ notitie op de deal als die er is)
    } else if (!a.pdf_url && this.documents && this.documents.configured) {
      try {
        let company = null;
        try { const r = await this.pool.query("SELECT value FROM settings WHERE key = 'customer_mail'"); company = r.rows[0] && r.rows[0].value && r.rows[0].value.signature; } catch (e) { /* standaardgegevens */ }
        const pdf = await buildPdf(a, { checklist, photos: pdfPhotos, company });
        const folder = await this.documents.ensureProjectFolder(a.project_id);
        const { driveId } = await this.documents.drive();
        const sub = await this.documents._ensureChild(driveId, folder.id, 'Veiligheid');
        const stamp = FMT_DT.format(new Date(a.performed_at)).replace(/[/:]/g, '-').replace(/,?\s+/g, ' ');
        const file = await this.documents.upload(sub.id, `LMRA ${stamp} ${RESULT_LABEL[a.result].replace(/[^\w ]+/g, '').trim()}.pdf`, pdf, null);
        await this.pool.query('UPDATE site_assessments SET pdf_url = $2, pdf_error = NULL WHERE id = $1', [a.id, file.webUrl || file.url || null]);
      } catch (e) {
        errors.push(`PDF: ${e.message}`);
        await this.pool.query('UPDATE site_assessments SET pdf_error = $2 WHERE id = $1', [a.id, e.message.slice(0, 500)]);
      }
    }
    // 3. notitie op de deal in Teamleader
    if (!a.note_at && this.notes && a.deal_id) {
      try {
        const issues = (a.answers || []).filter((r) => r.answer === 'nee')
          .map((r) => `- ${r.id} ${r.text}\n  ${r.stop && !r.resolved ? 'NIET OPGELOST' : 'Maatregel'}: ${r.measure || '-'}`);
        const fresh = (await this.pool.query('SELECT pdf_url FROM site_assessments WHERE id = $1', [a.id])).rows[0] || {};
        const note = `🦺 Werfrisicoanalyse (LMRA) ${FMT_DT.format(new Date(a.performed_at))} – ${RESULT_LABEL[a.result]}\n`
          + `Ploeg: ${(a.team || []).map((t) => t.name).join(', ')}\nIngevuld door: ${a.created_by || '-'}\n`
          + `${issues.length ? `\nNee-antwoorden:\n${issues.join('\n')}\n` : '\nAlle punten in orde.\n'}`
          + `${fresh.pdf_url ? `\nPDF: ${fresh.pdf_url}` : ''}`;
        await this.notes.addDealNote(a.deal_id, note.slice(0, 5000));
        await this.pool.query('UPDATE site_assessments SET note_at = now(), note_error = NULL WHERE id = $1', [a.id]);
      } catch (e) {
        errors.push(`Teamleader: ${e.message}`);
        await this.pool.query('UPDATE site_assessments SET note_error = $2 WHERE id = $1', [a.id, e.message.slice(0, 500)]);
      }
    }
    if (errors.length) console.warn(`[lmra] #${a.id}: ${errors.join(' | ')}`);
    return { ok: !errors.length, errors };
  }

  async list({ projectId = null, limit = 50, today = false } = {}) {
    const where = []; const vals = [];
    if (projectId) { vals.push(projectId); where.push(`project_id = $${vals.length}`); }
    // app: enkel de analyses van vandaag (om na te kijken of er voor een werf al een is)
    if (today) where.push(`(performed_at AT TIME ZONE '${TZ}')::date = (now() AT TIME ZONE '${TZ}')::date`);
    const r = await this.pool.query(
      `SELECT id, project_id, deal_id, customer, project_title, result, team, created_by, performed_at, pdf_url, pdf_error, note_at, note_error, answers, checklist_version
       FROM site_assessments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY performed_at DESC LIMIT ${Math.min(200, Number(limit) || 50)}`,
      vals);
    return r.rows;
  }

  /**
   * Herinnering: uitvoering vandaag ingepland (start + 2 uur voorbij) en nog geen risicoanalyse voor dat
   * project vandaag -> mail naar de ingeplande medewerkers. Eén keer per project per dag.
   */
  async runReminders({ now = new Date(), afterHours = REMINDER_AFTER_HOURS } = {}) {
    if (!this.mailService || !this.mailService.configured) return { sent: 0, skipped: true };
    if (this._remRunning) return { sent: 0, skipped: true };
    this._remRunning = true;
    let sent = 0;
    try {
      const today = FMT_DAY.format(now);
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
      const nowMin = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
      if (nowMin < 7 * 60 || nowMin > 19 * 60) return { sent: 0 };
      const rows = (await this.pool.query(
        `SELECT p.project_id, p.project_title, d.customer, d.title AS deal_title,
                COALESCE(a.start_time, i.start_time) AS start_time, a.user_ids, COALESCE(a.user_names, i.team_label) AS users
           FROM projects p JOIN deals d ON d.deal_id = p.deal_id
           LEFT JOIN project_appointments a ON a.project_id = p.project_id
           LEFT JOIN project_installations i ON i.project_id = p.project_id
          WHERE COALESCE(p.closed, FALSE) = FALSE
            AND $1::date BETWEEN COALESCE(a.install_date, i.install_date) AND COALESCE(a.end_date, i.end_date, a.install_date, i.install_date)
            AND NOT EXISTS (SELECT 1 FROM site_assessments s WHERE s.project_id = p.project_id
                              AND (s.performed_at AT TIME ZONE '${TZ}')::date = $1::date)
            AND NOT EXISTS (SELECT 1 FROM lmra_reminders r WHERE r.project_id = p.project_id AND r.day = $1::date)`, [today])).rows;
      for (const x of rows) {
        const st = x.start_time ? String(x.start_time).slice(0, 5) : '08:00';
        const startMin = Number(st.slice(0, 2)) * 60 + Number(st.slice(3, 5));
        if (nowMin < startMin + afterHours * 60) continue;
        // eslint-disable-next-line no-await-in-loop
        const to = await this._recipients(x);
        // claim: nooit twee keer dezelfde dag
        // eslint-disable-next-line no-await-in-loop
        const claim = await this.pool.query(
          `INSERT INTO lmra_reminders (project_id, day, to_email, status) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING project_id`,
          [x.project_id, today, to.join(', ') || null, to.length ? 'sent' : 'no_recipient']);
        if (!claim.rows.length || !to.length) continue;
        const what = [x.customer, x.project_title || x.deal_title].filter(Boolean).join(' – ');
        const html = `<p>Hallo,</p>
          <p>Voor de werf <b>${escHtml(what)}</b> (vandaag ingepland vanaf ${st}) werd nog geen risicoanalyse (LMRA) ingevuld.</p>
          <p>Vergeet ze niet: open de Ecofinity-app → <b>Werf</b> → <b>🦺 Nieuwe risicoanalyse</b>.</p>
          <p><a href="${this.appUrl}#/werf/nieuw">Risicoanalyse invullen</a></p>
          <p style="color:#777; font-size:12px;">Al gedaan op papier of bij een andere werf ingevuld? Dan mag je deze mail negeren.</p>`;
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.mailService.mailer.send({ to, subject: `Risicoanalyse vergeten? ${x.customer || ''}`.trim(), html });
          sent += 1;
        } catch (err) {
          // eslint-disable-next-line no-await-in-loop
          await this.pool.query(`UPDATE lmra_reminders SET status = 'failed', error = $3 WHERE project_id = $1 AND day = $2`, [x.project_id, today, String(err.message).slice(0, 300)]);
          console.warn('[lmra] herinnering mislukt:', err.message);
        }
      }
    } finally { this._remRunning = false; }
    if (sent) console.log(`[lmra] ${sent} herinnering(en) risicoanalyse verstuurd`);
    return { sent };
  }

  /** E-mailadressen van de ingeplande mensen: Teamleader-gebruikers, extra teamleden met cockpit-account, of op naam. */
  async _recipients(x) {
    const out = new Set();
    const ids = Array.isArray(x.user_ids) ? x.user_ids : [];
    const tl = ids.filter((id) => !/^x\d+$/.test(id));
    if (tl.length || x.users) {
      await this._tlUser({ email: '', name: '' }).catch(() => null); // laadt de Teamleader-gebruikers
      const list = (this._tlUsers && this._tlUsers.list) || [];
      for (const id of tl) { const u = list.find((y) => y.id === id); if (u && u.email) out.add(u.email); }
    }
    const extras = ids.filter((id) => /^x\d+$/.test(id)).map((id) => Number(id.slice(1)));
    if (extras.length) {
      const r = await this.pool.query(
        'SELECT u.email FROM agenda_members m JOIN users u ON u.id = m.user_id WHERE m.id = ANY($1::int[]) AND u.active', [extras]).catch(() => ({ rows: [] }));
      r.rows.forEach((y) => y.email && out.add(String(y.email).toLowerCase()));
    }
    if (!out.size && x.users) {
      // geen ID's (bv. uitvoering uit een Teamleader-afspraak): op naam zoeken bij de cockpit-gebruikers en in Teamleader
      const names = String(x.users).split(',').map(normPerson).filter(Boolean);
      const users = (await this.pool.query('SELECT name, email FROM users WHERE active').catch(() => ({ rows: [] }))).rows;
      const list = (this._tlUsers && this._tlUsers.list) || [];
      for (const n of names) {
        const u = users.find((y) => normPerson(y.name) === n) || list.find((y) => normPerson(y.name) === n);
        if (u && u.email) out.add(String(u.email).toLowerCase());
      }
    }
    return [...out];
  }

  async get(id) {
    const r = await this.pool.query('SELECT * FROM site_assessments WHERE id = $1', [id]);
    if (!r.rows.length) throw fail(404, 'Analyse niet gevonden.');
    return r.rows[0];
  }
}

module.exports = { LmraService, DEFAULT_CHECKLIST, evaluate, suggestedBlocks, buildPdf, RESULT_LABEL, decoratePages };
