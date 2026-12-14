/**
 * Foto van de woning bij een adres (offerte-opvolging: snel herkennen over welke klant het gaat).
 *
 *  - Luchtfoto: Vlaamse orthofoto (geo.api.vlaanderen.be, gratis, geen sleutel), adres via de
 *    Vlaamse geolocation-API. Werkt enkel voor adressen in Vlaanderen.
 *  - Straatbeeld: Google Street View Static API, enkel als GOOGLE_MAPS_API_KEY ingesteld is.
 *    Eerst de (gratis) metadata-call: geen beeld beschikbaar -> geen betaalde beeld-call.
 * Beelden en coördinaten worden in het geheugen bewaard, zodat hetzelfde adres niet steeds opnieuw
 * opgevraagd wordt.
 */
const GEO_URL = 'https://geo.api.vlaanderen.be/geolocation/v4/Location';
const ORTHO_URL = 'https://geo.api.vlaanderen.be/OMWRGBMRVL/wms';
const SV_META = 'https://maps.googleapis.com/maps/api/streetview/metadata';
const SV_IMG = 'https://maps.googleapis.com/maps/api/streetview';
const W = 480; const H = 300;
const fail = (status, message) => Object.assign(new Error(message), { status });

/** Varianten van een adres om te zoeken: volledig, zonder gemeente, straat + postcode (pure functie, getest). */
function addressVariants(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  // huisnummers zoals "20+" of "20 +" (Teamleader) kent de Vlaamse adresdienst niet
  const a = raw.replace(/(\d)\s*[+*]+/g, '$1');
  const out = [a];
  const m = /^(.*?\d+\s*[a-z]?(?:\s*(?:bus|\/)\s*\S+)?)\s*,\s*(\d{4})\s+(.+)$/i.exec(a);
  if (m) {
    out.push(`${m[1].replace(/\s*(bus|\/)\s*\S+$/i, '')}, ${m[2]}`);
    out.push(`${m[1].replace(/\s*(bus|\/)\s*\S+$/i, '')} ${m[3]}`);
  }
  // laatste redmiddel: huisnummer zonder letter/toevoeging (bv. 12A -> 12)
  const plain = a.replace(/(\d+)\s*[a-z](?=\s*,|\s*$)/i, '$1');
  if (plain !== a) out.push(plain);
  return [...new Set(out)];
}

/** WMS-kader (Lambert 72, meter) rond een punt met de verhouding van het beeld (pure functie, getest). */
function orthoBbox(x, y, widthM = 70) {
  const hM = widthM * (H / W);
  return [x - widthM / 2, y - hM / 2, x + widthM / 2, y + hM / 2].map((v) => Math.round(v * 10) / 10);
}

class LruCache {
  constructor(max) { this.max = max; this.map = new Map(); }
  get(k) { if (!this.map.has(k)) return undefined; const v = this.map.get(k); this.map.delete(k); this.map.set(k, v); return v; }
  set(k, v) { this.map.set(k, v); if (this.map.size > this.max) this.map.delete(this.map.keys().next().value); }
}

class HousePhotoService {
  constructor({ googleKey = process.env.GOOGLE_MAPS_API_KEY || '', fetchImpl } = {}) {
    this.googleKey = googleKey;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.geo = new LruCache(500);
    this.img = new LruCache(150);
  }

  async _json(url) {
    const r = await this.fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw fail(502, `HTTP ${r.status}`);
    return r.json();
  }

  /** Coördinaten in Vlaanderen (of null als het adres er niet gevonden wordt). */
  async locate(address) {
    const key = String(address || '').trim().toLowerCase();
    if (!key) throw fail(400, 'Geen adres.');
    const hit = this.geo.get(key);
    if (hit !== undefined) return hit;
    let loc = null;
    for (const q of addressVariants(address)) {
      // eslint-disable-next-line no-await-in-loop
      const j = await this._json(`${GEO_URL}?q=${encodeURIComponent(q)}&c=1`).catch(() => null);
      const r = j && j.LocationResult && j.LocationResult[0];
      if (r && r.Location && r.Location.X_Lambert72) {
        loc = { lat: r.Location.Lat_WGS84, lng: r.Location.Lon_WGS84, x: r.Location.X_Lambert72, y: r.Location.Y_Lambert72, exact: !!r.Housenumber, label: r.FormattedAddress || q };
        break;
      }
    }
    this.geo.set(key, loc);
    return loc;
  }

  /** Is er een straatbeeld? Zonder sleutel: nee. (metadata-calls zijn gratis bij Google) */
  async _streetMeta(address, loc) {
    if (!this.googleKey) return null;
    const ck = `sv:${String(address).toLowerCase()}`;
    const hit = this.geo.get(ck);
    if (hit !== undefined) return hit;
    const where = loc ? `${loc.lat},${loc.lng}` : address;
    const j = await this._json(`${SV_META}?location=${encodeURIComponent(where)}&source=outdoor&radius=60&key=${encodeURIComponent(this.googleKey)}`).catch(() => null);
    const meta = j && j.status === 'OK' ? { where, date: j.date || null, lat: j.location && j.location.lat, lng: j.location && j.location.lng } : null;
    this.geo.set(ck, meta);
    return meta;
  }

  /** Wat is er beschikbaar voor dit adres? */
  async info(address) {
    const loc = await this.locate(address);
    const sv = await this._streetMeta(address, loc);
    const lat = loc ? loc.lat : sv && sv.lat; const lng = loc ? loc.lng : sv && sv.lng;
    return {
      address,
      luchtfoto: !!loc,
      streetview: !!sv,
      streetviewDate: sv ? sv.date : null,
      streetviewConfigured: !!this.googleKey,
      exact: loc ? loc.exact : null,
      streetviewUrl: lat != null ? `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lng}` : null,
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`,
    };
  }

  /** Beeld als { type, buffer }. soort = 'luchtfoto' | 'streetview' */
  async image(address, soort) {
    const ck = `${soort}:${String(address || '').trim().toLowerCase()}`;
    const hit = this.img.get(ck);
    if (hit) return hit;
    let url;
    if (soort === 'streetview') {
      const loc = await this.locate(address);
      const sv = await this._streetMeta(address, loc);
      if (!sv) throw fail(404, 'Geen straatbeeld voor dit adres.');
      url = `${SV_IMG}?size=${W}x${H}&location=${encodeURIComponent(sv.where)}&fov=80&source=outdoor&radius=60&key=${encodeURIComponent(this.googleKey)}`;
    } else if (soort === 'luchtfoto') {
      const loc = await this.locate(address);
      if (!loc) throw fail(404, 'Adres niet gevonden in Vlaanderen.');
      const bbox = orthoBbox(loc.x, loc.y);
      url = `${ORTHO_URL}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=Ortho&STYLES=&CRS=EPSG:31370&BBOX=${bbox.join(',')}&WIDTH=${W}&HEIGHT=${H}&FORMAT=image/jpeg`;
    } else throw fail(400, 'Onbekende soort foto.');
    const r = await this.fetch(url, { signal: AbortSignal.timeout(10000) });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !/^image\//.test(type)) throw fail(502, `Foto ophalen mislukt (HTTP ${r.status}).`);
    const out = { type, buffer: Buffer.from(await r.arrayBuffer()) };
    this.img.set(ck, out);
    return out;
  }
}

function buildHousePhotoRouter(service) {
  const router = require('express').Router();
  const addr = (req) => String(req.query.adres || '').slice(0, 300);
  router.get('/info', async (req, res) => {
    res.set('Cache-Control', 'private, max-age=3600');
    try { res.json(await service.info(addr(req))); } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
  });
  router.get('/beeld', async (req, res) => {
    try {
      const { type, buffer } = await service.image(addr(req), String(req.query.soort || 'luchtfoto'));
      res.set('Content-Type', type); res.set('Cache-Control', 'private, max-age=604800');
      res.send(buffer);
    } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
  });
  return router;
}

module.exports = { HousePhotoService, buildHousePhotoRouter, addressVariants, orthoBbox };
