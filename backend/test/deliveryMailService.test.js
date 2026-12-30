const assert = require('assert');
const { DeliveryMailService } = require('../src/materials/deliveryMailService');

(async () => {
  // eenvoudige in-memory "database"
  const suppliers = [{ id: 7, name: 'Mitsubishi Electric', email: null, reminder_email: null, mail_domains: null }, { id: 8, name: 'Facq', email: 'verkoop@facq.be', reminder_email: null, mail_domains: null }];
  const projects = { a: { project_id: 'a', delivery_supplier_id: null }, b: { project_id: 'b', delivery_supplier_id: null } };
  const mails = []; const followups = []; const projUpd = [];
  const pool = { query: async (sql, p = []) => {
    if (/FROM suppliers$/.test(sql.trim()) || /SELECT id, name, email, reminder_email, mail_domains FROM suppliers/.test(sql)) return { rows: suppliers.map((s) => ({ ...s })) };
    if (/UPDATE suppliers SET mail_domains = \$2 WHERE id = \$1 AND/.test(sql)) { suppliers.find((s) => s.id === p[0]).mail_domains = p[1]; return { rows: [] }; }
    if (/SELECT 1 FROM delivery_mails WHERE message_key/.test(sql)) return { rows: mails.filter((m) => m.message_key === p[0]) };
    if (/FROM projects p JOIN deals d/.test(sql)) return { rows: [{ project_id: 'a', customer: 'Davy Pollaert', project_title: 'WP', current_phase_code: '03' }, { project_id: 'b', customer: 'Familie De Smet', current_phase_code: '02' }] };
    if (/INSERT INTO delivery_mails/.test(sql)) { const id = mails.length + 1; mails.push({ id, message_key: p[0], graph_id: p[1], supplier_id: p[7], status: p[8], delivery_date: p[9], tracking_url: p[11], attachments: JSON.parse(p[15]), candidates: JSON.parse(p[16]), state: p[17], mailbox: p[18] }); return { rows: [{ id }] }; }
    if (/SELECT \* FROM delivery_mails WHERE id/.test(sql)) return { rows: mails.filter((m) => m.id === p[0]) };
    if (/UPDATE projects SET delivery_status/.test(sql)) { projUpd.push(p); return { rows: [] }; }
    if (/UPDATE delivery_mails SET state = 'linked'/.test(sql)) { Object.assign(mails.find((m) => m.id === p[0]), { state: 'linked', project_id: p[1], linked_by: p[2] }); return { rows: [] }; }
    if (/UPDATE delivery_mails SET state = 'ignored'/.test(sql)) { mails.find((m) => m.id === p[0]).state = 'ignored'; return { rows: [] }; }
    return { rows: [] };
  } };
  const projectsRepo = { getProjectRow: async (id) => projects[id] || null, setFollowup: async (id, f, a) => followups.push([id, f, a]) };
  const calls = [];
  const graph = async (url) => { calls.push(url); if (/\/m4\/attachments\?/.test(url)) return { value: [{ id: 'p', name: 'bon.pdf', size: 10, isInline: false }] }; if (/\/attachments\?/.test(url)) return { value: [] }; return {}; };
  const svc = new DeliveryMailService({ pool, projectsRepo, mailbox: 'steven@ecofinity.eu', graph });
  const msg = (id, from, subject, preview = '', att = false) => ({ id, internetMessageId: `<${id}>`, subject, from: { emailAddress: { address: from, name: 'x' } }, receivedDateTime: '2026-12-15T09:08:00Z', bodyPreview: preview, hasAttachments: att });
  const body = 'Beste klant,\nIn bijlage ontvangt u een overzicht van het materiaal dat voor u werd geladen.\nZending 99468221 is verzonden via GHEERAERT,\nLink: https://my.gheeraert.be/TrackOrder?TrackID=ME99468221';
  const st = await svc.handleInbox([
    msg('m1', 'administratie@meb.mee.com', 'Uw bestelling Davy Pollaert is geladen', '', true),
    msg('m2', 'hello@bold.com', 'The wait is over. Bold Keypad is here!', 'Pre-order yours today'),
    msg('m3', 'saartje@klant.be', 'Enkele vraagjes', 'Dag Steven'),
    msg('m4', 'noreply@projectzero.be', 'Uw levering is onderweg', 'Uw zending is verzonden, zie leveringsbon', true),
    msg('m5', 'verkoop@facq.be', 'Factuur 12345', 'In bijlage uw factuur'),
  ], { fullText: async (m) => (m.id === 'm1' ? body : m.bodyPreview) });
  assert.strictEqual(suppliers[0].mail_domains, 'mee.com', 'Mitsubishi-domein vooraf ingevuld');
  assert.deepStrictEqual(st, { delivery: 1, linked: 1, pending: 0, unknown: 1 });
  assert.strictEqual(mails.length, 2, 'nieuwsbrief, klantmail en factuur worden niet bewaard');
  assert.strictEqual(mails[0].state, 'linked'); assert.strictEqual(mails[0].project_id, 'a'); assert.strictEqual(mails[0].linked_by, 'automatisch');
  assert.deepStrictEqual(followups[0], ['a', { deliveryDate: '2026-12-16', deliverySupplierId: 7 }, 'leveringsmail']);
  assert.deepStrictEqual(projUpd[0], ['a', 'verzonden', 'https://my.gheeraert.be/TrackOrder?TrackID=ME99468221']);
  assert.strictEqual(mails[1].state, 'unknown_supplier');
  // dezelfde mail niet opnieuw
  const st2 = await svc.handleInbox([msg('m1', 'administratie@meb.mee.com', 'Uw bestelling Davy Pollaert is geladen', '', true)], { fullText: async () => body });
  assert.strictEqual(st2.delivery, 0);
  // geen zekere match -> toe te wijzen, daarna manueel koppelen met andere datum
  await svc.handleInbox([msg('m6', 'x@meb.mee.com', 'Uw bestelling is geladen', 'Zending 123456 is verzonden')], { fullText: async (m) => m.bodyPreview });
  const pend = mails.find((m) => m.message_key === 'dlv:<m6>');
  assert.strictEqual(pend.state, 'pending');
  await svc.link(pend.id, { projectId: 'b', deliveryDate: '2026-12-20', user: 'Steven' });
  assert.deepStrictEqual(followups.at(-1), ['b', { deliveryDate: '2026-12-20', deliverySupplierId: 7 }, 'Steven']);
  await assert.rejects(svc.link(mails[1].id, { projectId: 'a' }), /leverancier/);
  await assert.rejects(svc.link(pend.id, { projectId: 'zz' }), /niet gevonden/);
  assert.strictEqual(mails[0].mailbox, 'steven@ecofinity.eu');
  // orderbevestiging in info@: bijlagen uit info@ ophalen, status 'bevestigd' overschrijft 'verzonden' niet
  calls.length = 0;
  projects.a.delivery_status = 'verzonden';
  await svc.handleInbox([msg('m7', 'orders@meb.mee.com', 'Orderbevestiging 4500998877', 'Uw referentie: Davy Pollaert\nVerwachte leverdatum: 22/12/2026', true)], { fullText: async (m) => m.bodyPreview, mailbox: 'info@ecofinity.eu' });
  const oc = mails.find((m) => m.message_key === 'dlv:<m7>');
  assert.strictEqual(oc.mailbox, 'info@ecofinity.eu'); assert.strictEqual(oc.state, 'linked');
  assert.ok(calls.some((u) => u.includes('/users/info%40ecofinity.eu/messages/m7/attachments')));
  assert.deepStrictEqual(projUpd.at(-1), ['a', null, null], 'status niet teruggezet naar bevestigd');
  assert.deepStrictEqual(followups.at(-1)[1].deliveryDate, '2026-12-22');
  // bijlagen: ook als de lijst hasAttachments=false zegt, en een "inline" pdf telt mee (een logo niet)
  svc.graph = async (url) => (/attachments\?/.test(url) ? { value: [{ id: 'l', name: 'logo.png', contentType: 'image/png', size: 5, isInline: true }, { id: 'p', name: 'SO143641.pdf', contentType: 'application/pdf', size: 5, isInline: true }] } : {});
  await svc.handleInbox([msg('m8', 'verkoop@facq.be', 'Uw levering', 'Uw levering is verzonden', false)], { fullText: async (m) => m.bodyPreview });
  assert.deepStrictEqual(mails.at(-1).attachments.map((a) => a.name), ['SO143641.pdf']);
  // herstel van oude mails: bijlagen aanvullen en pdf in het dossier; verdwenen mail niet blijven proberen
  const upd = []; const saved = []; const q0 = pool.query;
  pool.query = async (sql, p) => { if (/NOT attachments_found/.test(sql)) return { rows: [{ id: 1, graph_id: 'g1', mailbox: 'x', state: 'linked', project_id: 'a' }, { id: 2, graph_id: 'weg', mailbox: 'x', state: 'linked', project_id: 'a' }, { id: 3, graph_id: 'weg', message_key: 'dlv:<v1@x>', mailbox: 'x', state: 'linked', project_id: 'b' }] }; if (/attachments_found = TRUE/.test(sql)) { upd.push(p[0]); return { rows: [] }; } return q0(sql, p); };
  const g0 = svc.graph; svc.graph = async (url) => { if (/internetMessageId/.test(url)) return { value: [{ id: 'verplaatst' }] }; if (/\/weg\//.test(url)) throw Object.assign(new Error('weg'), { status: 404 }); return g0(url); };
  svc._saveDocs = async (row, pid) => saved.push([row.id, pid, row.attachments.length]);
  assert.strictEqual(await svc.repairAttachments(), 2);
  assert.deepStrictEqual(upd, [1, 2, 3]); assert.deepStrictEqual(saved, [[1, 'a', 1], [3, 'b', 1]]);
  console.log('deliveryMailService OK');
})().catch((e) => { console.error(e); process.exit(1); });
