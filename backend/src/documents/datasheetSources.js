/**
 * Waar de cockpit datasheets haalt: documenten van de fabrikant, zo veel mogelijk van zijn eigen site.
 *  - CATALOG: vaste links, elk nagekeken op model (januari 2027);
 *  - SITES: sites die de cockpit zelf doorloopt en waar elke productfiche het model in haar naam heeft.
 * Liever geen datasheet dan die van een ander model: twijfelgevallen staan hier bewust niet in.
 */
const A = 'https://www.alphaess.com/Public/Uploads/uploadfile/files';
const ME = 'https://www.mitsubishi-les.com/assets/documents/57344';
const MODEL = /\b(?:MXZ|MUZ|MSZ|SUZ|PUZ|PUHZ|MUFZ|MFZ|MLZ|SLZ|SEZ|SFZ|PLA|PCA|PKA|PEAD|ERST|ERSD|ERSC|ERPX|ERPT|ERSE|EHST)-[A-Z0-9]*\d[A-Z0-9]*(?:-[A-Z]+\d+[A-Z]*)?/g;
const INDOOR = /^(MSZ|MFZ|MLZ|SLZ|SEZ|SFZ|PLA|PCA|PKA|PEAD)-/;
const ecodan = (tank, out, id) => ({ name: `Mitsubishi Electric Ecodan ${out} met ${tank} (FR).pdf`, url: `https://confort.mitsubishielectric.fr/documents/link/${id}/stream/1783410980-ECODAN-SET-${tank}_${out}-FIP.pdf`,
  terms: [tank, tank.replace(/^ERST/, 'ERST-')].map((t) => `${out} & ${t}`.toLowerCase()).join(', ') });
const HIK = 'https://assets.hikvision.com/prd/public/all/doc';
const CATALOG = [
  { name: 'Alpha ESS SMILE-G3-BAT-9.3S datasheet.pdf', url: `${A}/20251125/Datasheet-SMILE-G3-BAT-9.3S_EN_V2.0_AlphaESS_15062025-442.pdf`, terms: 'alphag3bat903, g3 bat 9.3kwh, g3 bat 9.3' },
  { name: 'Alpha ESS SMILE-G3-S3.6 S5 B5 datasheet.pdf', url: `${A}/20240621/Datasheet_EN_SMILE-G3-S3.6&S5&B5_V11.22052024.pdf`, terms: 'alphag3s5, alphag3s3.6, alphag3b5, g3s3.6, g3b5, g3s5, g3 s5, g3 s3.6, g3 b5' },
  { name: 'Alpha ESS SMILE-G3-T4 T5 T6 T8 T10 datasheet.pdf', url: `${A}/20250313/Datasheet_EU_SMILE-G3-T4&T5&T6&T8&T10_V10.24012025-876.pdf`, terms: ['4', '5', '6', '8', '10'].map((n) => `alphag3t${n}, g3 t${n}`).join(', ') },
  { name: 'Alpha ESS SMILE-G3-T12 T15 T20 datasheet.pdf', url: `${A}/20250313/Datasheet_EU_SMILE-G3-T12&15&20_V10.24012025.pdf`, terms: ['12', '15', '20'].map((n) => `alphag3t${n}, g3 t${n}`).join(', ') },
  { name: 'Osda ODA-24V-MHDBRz 450-470Wp full black datasheet.pdf', url: 'https://portal.project-zero.be/web/image/3921175?unique=91bc35bc1cddf60b73a39a955b16ee0705bec250', terms: 'osda460, osda 460wp, oda460-24v-mhdbrz' },
  { name: 'Trina Vertex S+ NEG18R.28 485-510Wp datasheet.pdf', url: 'https://vertexsplus.trinasolar.com/wp-content/uploads/2025/01/Datasheet_Vertex-S_NEG18R.28_EN_2024_C_web.pdf', terms: 'trina500, trina 500wp' },
  { name: 'ClickFit Evo pannendak handleiding.pdf', url: 'https://enstall.syncforce.com/da/e269fb6d-e21d-4ce8-b0f8-e72c3fa32912', terms: 'cif1008045, clickfit evo dakhaak' },
  { name: 'Easee Charge Up productfiche.pdf', url: 'https://download.easee.com/m/2dcca57491b3a0a2/original/-EN-Charge-Up-Productsheet.pdf', terms: 'easchargeup, easee charge up' },
  { name: 'Easee Equalizer P1 productfiche.pdf', url: 'https://download.easee.com/m/7845f1486aa940be/original/NL_Easee_Equalizer_P1_Productsheet.pdf', terms: 'easeqp1, easee equalizer' },
  { name: 'SMA Sunny Boy 3.0-6.0 AV-41 datasheet.pdf', url: 'https://files.sma.de/downloads/SB30-60-DS-nl-61.pdf', terms: 'sunny boy 1av41, smasb501av41, smasb361av41' },
  { name: 'Atlantic warmtepompboilers Explorer en Calypso 2024.pdf', url: 'https://atlanticclimate.nl/wp-content/uploads/sites/3/2024/05/Atlantic_Warmtepompboilers_2024.pdf', terms: 'atlantic explorer, atlantic calypso' },
  { name: 'QCells Q.TRON BLK S-G3R.12+ BFG 435-445Wp datasheet.pdf', url: 'https://www.energiepositief.nl/wp-content/uploads/Qcells_Data_sheet_Q.TRON_BLK_S-G3R.12-BFG_435-445_2024-05_Rev01_NL.pdf', terms: 'qtron440, qcells q.tron 440wp' },
  { name: 'Chint DTSU666 energiemeter handleiding.pdf', url: 'https://www.chintglobal.com/content/dam/chint/global/product-center/instruments-meters/electricity-meter/din-rail-meter/dtsu666/manual/DTSU666%20DSSU666%20User%20Manual.pdf', terms: 'alphadtsu3, alphadtsu6, dtsu meter, dtsu666' },
  { name: 'Zehnder ComfoAir Q350 Q450 Q600 technische specificatie.pdf', url: 'https://zehnder.compano.com/Data/Environments/000001/Attachment/Bijlage/PRD/CSY/WTW/ComfoAir_Q/Documenten/Technische-specificatie-zehnder-comfoair-q.pdf', terms: 'comfoair q350, comfoair q450, comfoair q600' },
  { name: 'Hikvision DS-KIS602(B) videofoonkit datasheet.pdf', url: `${HIK}/m000066094/DS-KIS602B_Video-Intercom-Bundle_Datasheet_20240311.pdf`, terms: 'ds-kis602(b)' },
  { name: 'Hikvision DS-KD7003EY-IME2 buitenpost datasheet.pdf', url: `${HIK}/m000073330/DS-KD7003EY-IME2_Datasheet_20240528.pdf`, terms: 'ds-kd7003ey-ime2' },
  { name: 'Hikvision DS-7608NXI-K1-8P(D) recorder datasheet.pdf', url: 'https://assets.hikvision.com/prd/normal/all/doc/m000141843/DS-7608NXI-K1_8PD_Datasheet_20261010.pdf', terms: 'ds-7608nxi-k1/8p' },
  ecodan('ERST20D-VM6E', 'SUZ-SHWM30VAH', 13100), ecodan('ERST20D-VM6E', 'SUZ-SHWM40VAH', 13098), ecodan('ERST30D-VM6EE', 'SUZ-SHWM30VAH', 13165), ecodan('ERST30D-VM6EE', 'SUZ-SHWM40VAH', 13164),
  ...[['2F33VF4', 58750], ['2F42VF4', 58751], ['2F53VF4', 58752], ['2F53VFHZ2', 58753], ['3F54VF4', 58756], ['3F68VF4', 58757], ['4F72VF4', 58759], ['4F80VF4', 58760], ['4F83VF2', 58761], ['4F83VFHZ2', 58762], ['5F102VF2', 58763], ['6F120VF2', 58764]]
    .map(([m, id]) => mitsubishi(`PS MXZ-${m}`, `${ME}/${id}/ps-mxz-${m.toLowerCase()}-${id}.pdf`)),
  ...[['25', 58380], ['35', 58381], ['50', 58382], ['60', 58383]].map(([n, id]) => mitsubishi(`PS MFZ-KT${n}VG SUZ-M${n}VA`, `${ME}/${id}/ps-${n}-mfz-ktvg-suz-m-${id}.pdf`)),
];
const SITES = [{ host: 'www.mitsubishi-les.com', prefix: '/nl-be/', start: ['https://www.mitsubishi-les.com/nl-be/airconditioners-van-mitsubishi-electric-2689.html', 'https://www.mitsubishi-les.com/nl-be/warmtepompen-van-mitsubishi-electric-2752.html',
  'https://www.mitsubishi-les.com/nl-be/standaard-wandunits-msz-ay-22410.html', 'https://www.mitsubishi-les.com/nl-be/mxz-multisplit-buitenunits-warmtepomp-inverter-22411.html', 'https://www.mitsubishi-les.com/nl-be/vloerunits-mfz-kt-22415.html',
  'https://www.mitsubishi-les.com/nl-be/ecodan-warmtepomp-puz-wz-met-r290-hoge-temperaturen-lage-impact-23552.html'] }];

/** Herkenning van een Mitsubishi-model: hetzelfde model, ook zonder generatiecijfer (VF4 -> VF) en met kleurletter (LN). Nooit een andere generatie (VF5). */
function modelTerms(model) {
  const m = model.toLowerCase(); const ln = /^msz-ln/.test(m);
  const p = /^(.*[a-z])(\d)$/.exec(ln ? m.replace(/([0-9g])[wvbr]$/, '$1') : m);
  const base = p && /v[a-z]*$/.test(p[1]) ? [p[1] + p[2], p[1]] : [ln ? m.replace(/([0-9g])[wvbr]$/, '$1') : m];
  return base.flatMap((b) => (ln ? [b, ...['w', 'v', 'b', 'r'].map((c) => b + c)] : [b]));
}
/** "PS MFZ-KT35VG SUZ-M35VA" -> bestand met herkenningswoorden. Staat er een binnenunit in, dan telt enkel die: dezelfde buitenunit staat in vele fiches. */
function mitsubishi(title, url) {
  // "PS 35 MSZ-LNVG2W MUZ-LNVG2": het vermogen staat vooraan, niet in het model
  const t = String(title).toUpperCase().replace(/^PS[- ](\d{2})[- ](MSZ|MFZ|MLZ)-([A-Z]{2})(V[A-Z0-9]*)(?=[- ]|$)/, 'PS $2-$3$1$4 ').replace(/([A-Z0-9])-(?=(?:MUZ|SUZ|MUFZ)-)/g, '$1 ');
  const all = [...new Set(t.replace(/_/g, ' ').match(MODEL) || [])];
  const indoor = all.filter((x) => INDOOR.test(x)); const models = indoor.length ? indoor : all;
  if (!models.length) return null;
  const label = models.map((x) => (/^MSZ-LN/.test(x) ? x.replace(/([0-9G])[WVBR]$/, '$1') : x)).join(' '); // kleur maakt geen verschil
  return { name: `Mitsubishi Electric ${label} productfiche.pdf`, url, terms: [...new Set(models.flatMap(modelTerms))].join(', ') };
}

const decode = (s) => String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'");
/** Links uit een pagina: productfiches (PS ...) en verdere productpagina's van dezelfde site. */
function readPage(html, pageUrl, site) {
  const files = []; const pages = [];
  for (const m of String(html).matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = (/\bhref\s*=\s*["']([^"']+)["']/i.exec(m[1]) || [])[1]; if (!href) continue;
    let u; try { u = new URL(decode(href), pageUrl); } catch (e) { continue; }
    if (u.protocol !== 'https:' || u.hostname !== site.host) continue;
    u.hash = '';
    if (/\.pdf$/i.test(u.pathname)) {
      const slug = decodeURIComponent(u.pathname.split('/').pop()).replace(/(-\d+)?\.pdf$/i, '');
      if (!/^ps[-_ ]/i.test(slug)) continue;
      const label = decode(`${m[1]} ${m[2]}`.replace(/<[^>]+>/g, ' ')); const t = /PS [^"<>]*?\.pdf/i.exec(label);
      const f = mitsubishi(slug.replace(/^ps[-_ ]/i, 'PS '), u.href) || (t && mitsubishi(t[0].replace(/\.pdf$/i, ''), u.href));
      if (f) files.push(f);
    } else if (u.pathname.startsWith(site.prefix) && /-\d{3,}\.html$/.test(u.pathname)) { u.search = ''; pages.push(u.href); }
  }
  return { files, pages };
}

/** Eén document per toestel: de eerste wint. */
const unique = (files) => { const seen = new Set(); return files.filter((f) => { const k = f.terms.split(',')[0].trim(); if (seen.has(k)) return false; seen.add(k); return true; }); };

/** Site doorlopen vanaf de productpagina's (begrensd in aantal en tijd). */
async function crawl(site, getHtml, { maxPages = 200, budgetMs = 40000 } = {}) {
  const until = Date.now() + budgetMs; const seen = new Set(site.start); let queue = [...site.start]; const found = new Map(); let n = 0; let failed = 0;
  while (queue.length && n < maxPages && Date.now() < until) {
    const part = queue.slice(0, 5); queue = queue.slice(5); n += part.length;
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(part.map(async (url) => {
      let html; try { html = await getHtml(url); } catch (e) { failed += 1; return; }
      const r = readPage(html, url, site);
      r.files.forEach((f) => { if (!found.has(f.url)) found.set(f.url, f); });
      r.pages.forEach((p) => { if (!seen.has(p)) { seen.add(p); queue.push(p); } });
    }));
  }
  // eerst de fiche van het toestel alleen, dan die met een gewone en pas dan die met een Hyper Heating-buitenunit
  const weight = (f) => { const s = f.url.toLowerCase(); return (/-(muz|suz|mufz)-/.test(s) ? 1 : 0) + (/(muz|suz|mufz)-[a-z0-9]*hz/.test(s) ? 1 : 0); };
  return { files: unique([...found.values()].sort((a, b) => weight(a) - weight(b))), pages: n, failed };
}

module.exports = { unique, CATALOG, SITES, mitsubishi, modelTerms, readPage, crawl };
