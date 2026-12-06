const assert = require('assert');
const QuoteFollowupService = require('../src/quotes/quoteFollowupService');

(async () => {
  const logs = []; const notes = [];
  const pool = { async query(sql, p) { if (/INSERT INTO quote_followup_log/.test(sql)) { logs.push(p); return { rows: [] }; } return { rows: [] }; } };
  const svc = new QuoteFollowupService({ quotesApi: { async addDealNote(id, t) { notes.push(t); } }, pool });
  await svc.addFeedback('d1', { content: 'Wacht op premie', author: 'Steven', mood: 'afhoudend' });
  assert.ok(/Gevoel bij het gesprek: 😕 Afhoudend/.test(notes[0]));
  assert.deepStrictEqual(JSON.parse(logs[0][4]), { mood: 'afhoudend' });
  await svc.addFeedback('d1', { content: 'Zonder gevoel', author: 'Steven' });
  assert.strictEqual(logs[1][4], null);
  await assert.rejects(svc.addFeedback('d1', { content: 'x', mood: 'blij' }), /Onbekend gevoel/);
  console.log('QUOTE MOOD TESTS OK');
})().catch((e) => { console.error(e); process.exit(1); });
