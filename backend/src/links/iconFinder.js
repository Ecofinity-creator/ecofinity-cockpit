/**
 * Zoekt een herkenbaar icoontje voor een website (Nuttige links), aan serverkant:
 *  1. <link rel="apple-touch-icon"/"icon"> op de pagina zelf en op de startpagina (ook van het hoofddomein,
 *     bv. app.smartgridone.com -> smartgridone.com, en www.<hoofddomein>)
 *  2. /favicon.ico op die adressen
 *  3. de icoonservices van Google en DuckDuckGo (die geven een fout als ze niets kennen)
 * Resultaat: data-URI (klein, in de database bewaard) of null.
 */
const axios = require('axios');
const dns = require('dns').promises;
const net = require('net');

const MAX_BYTES = 150 * 1024;
const TIMEOUT = 6000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:127.') || l.startsWith('::ffff:10.') || l.startsWith('::ffff:192.168.');
}

/** Enkel publieke adressen (geen interne netwerken of de server zelf). */
async function assertPublicHost(host) {
  if (!host || host === 'localhost' || /\.local$/i.test(host)) throw new Error('niet-publiek adres');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('niet-publiek adres');
}

async function get(url, { binary = false } = {}) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('enkel http(s)');
  await assertPublicHost(u.hostname);
  const res = await axios.get(url, {
    timeout: TIMEOUT, maxRedirects: 3, maxContentLength: binary ? MAX_BYTES : 2 * 1024 * 1024,
    responseType: binary ? 'arraybuffer' : 'text', validateStatus: () => true,
    headers: { 'User-Agent': UA, Accept: binary ? 'image/*,*/*;q=0.5' : 'text/html,*/*;q=0.5' },
  });
  const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || url;
  await assertPublicHost(new URL(finalUrl).hostname);
  return { status: res.status, data: res.data, type: String(res.headers['content-type'] || '').toLowerCase(), finalUrl };
}

/** Kandidaat-iconen uit de HTML van een pagina, groot eerst (apple-touch-icon is meestal 180px). */
function iconsFromHtml(html, baseUrl) {
  const out = [];
  const re = /<link\b[^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const tag = m[0];
    const rel = (/\brel\s*=\s*["']?([^"'>]+)/i.exec(tag) || [])[1] || '';
    if (!/icon/i.test(rel) || /mask-icon/i.test(rel)) continue;
    const href = (/\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag) || [])[1];
    if (!href || /^data:/i.test(href)) continue;
    const sizes = (/\bsizes\s*=\s*["']?(\d+)/i.exec(tag) || [])[1];
    let score = /apple-touch/i.test(rel) ? 180 : Number(sizes) || 32;
    if (/\.svg(\?|$)/i.test(href)) score = 10; // svg: werkt, maar liever een bitmap
    try { out.push({ url: new URL(href, baseUrl).href, score }); } catch (e) { /* ongeldige href */ }
  }
  return out.sort((a, b) => b.score - a.score);
}

function rootDomain(host) {
  const parts = host.split('.');
  return parts.length > 2 ? parts.slice(-2).join('.') : host;
}

function looksLikeImage(r) {
  if (r.status !== 200 || !r.data || !r.data.byteLength || r.data.byteLength > MAX_BYTES) return false;
  if (/^image\//.test(r.type)) return true;
  const b = Buffer.from(r.data);
  // ico (00 00 01 00), png, gif, jpeg
  return (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) || b.slice(1, 4).toString() === 'PNG' || b.slice(0, 3).toString() === 'GIF' || (b[0] === 0xff && b[1] === 0xd8);
}

function toDataUri(r) {
  let type = /^image\//.test(r.type) ? r.type.split(';')[0] : 'image/x-icon';
  const b = Buffer.from(r.data);
  if (b.slice(1, 4).toString() === 'PNG') type = 'image/png';
  return `data:${type};base64,${b.toString('base64')}`;
}

async function findIcon(pageUrl) {
  const u = new URL(pageUrl);
  const root = rootDomain(u.hostname);
  const origins = [...new Set([u.origin, `${u.protocol}//${root}`, `https://www.${root}`])];
  const tried = new Set();
  const tryImage = async (url) => {
    if (tried.has(url)) return null; tried.add(url);
    try { const r = await get(url, { binary: true }); return looksLikeImage(r) ? toDataUri(r) : null; } catch (e) { return null; }
  };
  // 1. iconen uit de HTML (de link zelf + startpagina's)
  for (const page of [pageUrl, ...origins.map((o) => `${o}/`)]) {
    let html;
    try { const r = await get(page); if (r.status === 200 && /html/.test(r.type)) html = { text: r.data, base: r.finalUrl }; } catch (e) { /* volgende */ }
    if (!html) continue;
    for (const c of iconsFromHtml(html.text, html.base).slice(0, 4)) {
      const icon = await tryImage(c.url); // eslint-disable-line no-await-in-loop
      if (icon) return icon;
    }
  }
  // 2. /favicon.ico
  for (const o of origins) {
    const icon = await tryImage(`${o}/favicon.ico`); // eslint-disable-line no-await-in-loop
    if (icon) return icon;
  }
  // 3. icoonservices (geven 404 als ze niets hebben)
  for (const host of [u.hostname, root]) {
    const icon = await tryImage(`https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=64&url=${encodeURIComponent(`https://${host}`)}`) // eslint-disable-line no-await-in-loop
      || await tryImage(`https://icons.duckduckgo.com/ip3/${host}.ico`); // eslint-disable-line no-await-in-loop
    if (icon) return icon;
  }
  return null;
}

module.exports = { findIcon, iconsFromHtml, rootDomain, isPrivateIp };
