const express = require('express');

/**
 * Publiek formulier voor de klant (geen login): /keuring/<token>
 * Datum bevestigen of andere keuringsdag kiezen + rijksregisternummer en EAN.
 */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(title, body) {
  return `<!DOCTYPE html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} – Ecofinity</title>
<style>
body{margin:0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#f3f5f0;color:#1f2a1c;}
.wrap{max-width:560px;margin:0 auto;padding:24px 16px 48px;}
.brand{font-weight:800;letter-spacing:.5px;color:#5E9E3A;font-size:20px;margin-bottom:2px}
.brand span{color:#E8892B}
.card{background:#fff;border:1px solid #e1e6dc;border-radius:14px;padding:20px;margin-top:16px}
h1{font-size:20px;margin:0 0 6px} p{line-height:1.5}
.date{font-size:18px;font-weight:700;color:#2f6417;background:#EAF5E2;border-radius:10px;padding:10px 12px;margin:10px 0}
label.opt{display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border:1px solid #dfe5da;border-radius:10px;margin:8px 0;cursor:pointer}
label.opt input{margin-top:3px}
.f{margin-top:14px} .f b{display:block;margin-bottom:4px} .f small{color:#6b7566;display:block;margin-top:4px}
input[type=text],textarea,select{width:100%;box-sizing:border-box;font-size:16px;padding:10px;border:1px solid #cfd8c8;border-radius:8px}
button{margin-top:18px;width:100%;font-size:17px;font-weight:700;padding:14px;border:0;border-radius:10px;background:#5E9E3A;color:#fff}
.err{background:#FCE4E1;color:#8e1b12;border-radius:10px;padding:10px 12px;margin-top:12px}
.ok{background:#EAF5E2;color:#2f6417;border-radius:10px;padding:12px}
.muted{color:#6b7566;font-size:13px}
</style></head><body><div class="wrap"><div class="brand">ECOFI<span>N</span>ITY</div><div class="muted">Energy &amp; Building Solutions</div>${body}</div></body></html>`;
}

const TIMES = []; for (let h = 8; h <= 17; h += 1) { TIMES.push(`${String(h).padStart(2, '0')}:00`); if (h < 17) TIMES.push(`${String(h).padStart(2, '0')}:30`); }
/** Uurkeuze bij "niet vóór" / "ten laatste om" (aparte velden: het formulier werkt zonder JavaScript). */
function timeSelect(kind, v) {
  const name = kind === 'na' ? 'prefTimeNa' : 'prefTimeVoor';
  const cur = String(v[name] || '') || (kind === 'na' ? '10:00' : '12:00');
  return `<select name="${name}" style="width:auto;display:inline-block;padding:4px 6px;font-size:15px">${TIMES.map((t) => `<option value="${t}" ${t === cur ? 'selected' : ''}>${t.replace(/^0/, '')}</option>`).join('')}</select>`;
}

function form(d, token, err, v0 = {}) {
  const v = !v0.pref && d.pref ? { ...v0, pref: d.pref.kind, [d.pref.kind === 'na' ? 'prefTimeNa' : 'prefTimeVoor']: d.pref.time } : v0;
  const pick = v.choice || 'ok';
  const pref = v.pref || (d.pref && d.pref.kind) || 'geen';
  return page('Keuring', `<div class="card">
  <h1>Keuring van uw installatie</h1>
  <p>Beste ${esc(d.customer)},<br>voor de keuring van uw installatie (${esc(d.project || '')}) stellen wij volgende dag voor:</p>
  <div class="date">📅 ${esc(d.proposedLabel || '—')}</div>
  <p class="muted">Het juiste uur laten we u weten zodra de planning van die dag rond is.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ''}
  <form method="post" action="/keuring/${esc(token)}" autocomplete="off">
    <label class="opt"><input type="radio" name="choice" value="ok" ${pick === 'ok' ? 'checked' : ''}> <span><b>Deze dag past</b></span></label>
    ${d.otherDays.length ? `<label class="opt"><input type="radio" name="choice" value="other" ${pick === 'other' ? 'checked' : ''}> <span><b>Liever een andere keuringsdag</b><br>
      <select name="otherDay">${d.otherDays.map((o) => `<option value="${esc(o.day)}" ${v.otherDay === o.day ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></span></label>` : ''}
    <label class="opt"><input type="radio" name="choice" value="none" ${pick === 'none' ? 'checked' : ''}> <span><b>Geen van deze dagen past</b><br><span class="muted">Wij nemen contact met u op.</span></span></label>
    <div class="f"><b>Voorkeur voor het tijdstip</b> <span class="muted">(optioneel)</span>
      <small style="margin:0 0 6px;">De keurder doet die dag een ronde langs meerdere klanten. We houden zoveel mogelijk rekening met uw voorkeur.</small>
      <label class="opt"><input type="radio" name="pref" value="geen" ${pref === 'geen' ? 'checked' : ''}> <span>Geen voorkeur, ik ben de hele dag thuis</span></label>
      <label class="opt"><input type="radio" name="pref" value="vm" ${pref === 'vm' ? 'checked' : ''}> <span>Liefst in de voormiddag</span></label>
      <label class="opt"><input type="radio" name="pref" value="nm" ${pref === 'nm' ? 'checked' : ''}> <span>Liefst in de namiddag</span></label>
      <label class="opt"><input type="radio" name="pref" value="na" ${pref === 'na' ? 'checked' : ''}> <span>Niet vóór ${timeSelect('na', v)}</span></label>
      <label class="opt"><input type="radio" name="pref" value="voor" ${pref === 'voor' ? 'checked' : ''}> <span>Ten laatste om ${timeSelect('voor', v)}</span></label>
    </div>
    ${d.rrnOk ? '<p class="muted">✓ Uw rijksregisternummer hebben we al ontvangen.</p>' : `<div class="f"><b>Uw rijksregisternummer</b>
      <input type="text" name="rrn" inputmode="numeric" placeholder="00.00.00-000.00" value="${esc(v.rrn || '')}" required>
      <small>Op de achterkant van uw identiteitskaart. Nodig om uw installatie na de keuring aan te melden.</small></div>`}
    ${d.eanOk ? '<p class="muted">✓ Uw EAN-code hebben we al ontvangen.</p>' : `<div class="f"><b>EAN-code van uw elektriciteitsaansluiting</b>
      <input type="text" name="ean" inputmode="numeric" placeholder="54…  (18 cijfers)" value="${esc(v.ean || '')}" required>
      <small>Op uw energiefactuur (begint met 54). De keurder heeft ze nodig voor het keuringsverslag.</small></div>`}
    <div class="f"><b>Opmerking</b> <span class="muted">(optioneel)</span><textarea name="note" rows="2">${esc(v.note || '')}</textarea></div>
    <button type="submit">Versturen</button>
    <p class="muted">Uw gegevens worden enkel gebruikt voor de keuring en de aanmelding van uw installatie, en worden veilig bewaard in uw klantdossier bij Ecofinity.</p>
  </form></div>`);
}

/** Keuringsdag staat al vast: enkel het ontbrekende rijksregisternummer en/of EAN vragen. */
function completeForm(d, token, err, v = {}) {
  return page('Keuring', `<div class="card">
  <h1>Gegevens voor de keuring</h1>
  <p>Beste ${esc(d.customer)},<br>de keuring van uw installatie (${esc(d.project || '')}) staat gepland op:</p>
  <div class="date">📅 ${esc(d.chosenLabel || d.proposedLabel || '—')}</div>
  <p>Wij hebben nog niet alle gegevens ontvangen. Vul a.u.b. hieronder aan wat nog ontbreekt.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ''}
  <form method="post" action="/keuring/${esc(token)}" autocomplete="off">
    ${d.rrnOk ? '<p class="muted">✓ Uw rijksregisternummer hebben we al ontvangen.</p>' : `<div class="f"><b>Uw rijksregisternummer</b>
      <input type="text" name="rrn" inputmode="numeric" placeholder="00.00.00-000.00" value="${esc(v.rrn || '')}" required>
      <small>Op de achterkant van uw identiteitskaart. Nodig om uw installatie na de keuring aan te melden.</small></div>`}
    ${d.eanOk ? '<p class="muted">✓ Uw EAN-code hebben we al ontvangen.</p>' : `<div class="f"><b>EAN-code van uw elektriciteitsaansluiting</b>
      <input type="text" name="ean" inputmode="numeric" placeholder="54…  (18 cijfers)" value="${esc(v.ean || '')}" required>
      <small>Op uw energiefactuur (begint met 54). De keurder heeft ze nodig voor het keuringsverslag.</small></div>`}
    <div class="f"><b>Opmerking</b> <span class="muted">(optioneel)</span><textarea name="note" rows="2">${esc(v.note || '')}</textarea></div>
    <button type="submit">Versturen</button>
    <p class="muted">Uw gegevens worden enkel gebruikt voor de keuring en de aanmelding van uw installatie, en worden veilig bewaard in uw klantdossier bij Ecofinity.</p>
  </form></div>`);
}

function buildInspectionPublicRouter({ inspections }) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'" });
    next();
  });
  const gone = (res) => res.status(404).send(page('Link ongeldig', '<div class="card"><h1>Deze link is niet (meer) geldig</h1><p>Neem contact op met Ecofinity: info@ecofinity.eu</p></div>'));
  router.get('/:token', async (req, res) => {
    try {
      const d = await inspections.formData(req.params.token);
      if (!d) return gone(res);
      if (d.status === 'confirmed' && d.rrnOk && d.eanOk) {
        return res.send(page('Keuring', `<div class="card"><h1>Bedankt!</h1><div class="ok">De keuring staat genoteerd op <b>${esc(d.chosenLabel || d.proposedLabel)}</b>. Het uur laten we u nog weten.</div></div>`));
      }
      if (d.status === 'confirmed') return res.send(completeForm(d, req.params.token));
      return res.send(form(d, req.params.token));
    } catch (e) { console.error('[keuring] formulier:', e.message); return res.status(500).send(page('Fout', '<div class="card"><h1>Er liep iets mis</h1><p>Probeer het later opnieuw.</p></div>')); }
  });
  router.post('/:token', express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
    const d = await inspections.formData(req.params.token).catch(() => null);
    if (!d) return gone(res);
    if (d.status === 'confirmed') {
      try {
        await inspections.complete(req.params.token, req.body || {});
        return res.send(page('Bedankt', `<div class="card"><h1>Bedankt!</h1><div class="ok">We hebben uw gegevens goed ontvangen. De keuring blijft gepland op <b>${esc(d.chosenLabel || d.proposedLabel)}</b>.</div></div>`));
      } catch (e) {
        return res.status(e.status && e.status < 500 ? e.status : 500).send(completeForm(d, req.params.token, e.status && e.status < 500 ? e.message : 'Er liep iets mis, probeer opnieuw.', req.body || {}));
      }
    }
    try {
      const r = await inspections.submit(req.params.token, req.body || {});
      const msg = r.status === 'confirmed'
        ? `De keuring staat genoteerd op <b>${esc(r.dayLabel)}</b>. Het juiste uur laten we u weten zodra de planning van die dag rond is.`
        : 'We hebben uw antwoord goed ontvangen en nemen contact met u op om een andere dag af te spreken.';
      return res.send(page('Bedankt', `<div class="card"><h1>Bedankt!</h1><div class="ok">${msg}</div></div>`));
    } catch (e) {
      return res.status(e.status && e.status < 500 ? e.status : 500).send(form(d, req.params.token, e.status && e.status < 500 ? e.message : 'Er liep iets mis, probeer opnieuw.', req.body || {}));
    }
  });
  return router;
}

module.exports = buildInspectionPublicRouter;
