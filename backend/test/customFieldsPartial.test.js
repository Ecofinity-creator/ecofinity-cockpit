/** Eigen velden in Teamleader altijd gedeeltelijk bijwerken: anders wist Teamleader alle andere velden van de klant. */
const assert = require('assert'); const fs = require('fs'); const path = require('path');
const { InspectionService } = require('../src/inspections/inspectionService');
const files = []; (function walk(d) { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } }(path.join(__dirname, '../src')));
let n = 0;
for (const f of files) for (const line of fs.readFileSync(f, 'utf8').split('\n')) if (/\.update'/.test(line) && /custom_fields\s*:/.test(line)) { n += 1; assert.ok(/custom_fields_update_strategy: 'partial'/.test(line), `${path.basename(f)}: ${line.trim()}`); }
assert.ok(n >= 2);
(async () => {
  const calls = []; const svc = Object.create(InspectionService.prototype);
  svc.client = { call: async (ep, body) => { calls.push([ep, body]); return {}; } }; svc._fieldIds = async () => ({ contact: { ean: 'E', rrn: 'R' }, company: { ean: 'CE' } });
  await svc.writeEan('contact', 'k', '541'); await svc.writeEan('company', 'b', '542');
  assert.deepStrictEqual(calls.map((c) => [c[0], c[1].custom_fields_update_strategy]), [['contacts.update', 'partial'], ['companies.update', 'partial']]);
  console.log('CUSTOM FIELDS PARTIAL OK');
})().catch((e) => { console.error(e); process.exit(1); });
