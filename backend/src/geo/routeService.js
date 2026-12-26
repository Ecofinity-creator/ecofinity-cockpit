/**
 * Afstand en rijtijd met de wagen tussen twee adressen (enkele rit).
 *  - Google Routes API als GOOGLE_MAPS_API_KEY ingesteld is en die dienst toelaat;
 *  - anders OSRM (OpenStreetMap), zoals bij de keuringsrondes. Beide zonder file.
 */
const GOOGLE = 'https://routes.googleapis.com/directions/v2:computeRoutes';

class RouteService {
  constructor({ geo, googleKey = process.env.GOOGLE_MAPS_API_KEY || '', osrmUrl = process.env.OSRM_URL || 'https://router.project-osrm.org', fetchImpl } = {}) {
    this.geo = geo; this.googleKey = googleKey; this.osrmUrl = String(osrmUrl).replace(/\/+$/, ''); this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  async _google(from, to) {
    const r = await this.fetch(GOOGLE, { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.googleKey, 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration' },
      body: JSON.stringify({ origin: { address: from }, destination: { address: to }, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE', regionCode: 'be' }) });
    const j = await r.json().catch(() => ({})); const x = j.routes && j.routes[0];
    if (!r.ok || !x || !(x.distanceMeters >= 0)) throw new Error((j.error && j.error.message) || `HTTP ${r.status}`);
    return { meters: x.distanceMeters, seconds: Number(String(x.duration || '').replace('s', '')) || 0, source: 'Google Maps' };
  }

  async _osrm(from, to) {
    const [a, b] = await Promise.all([this.geo.locate(from), this.geo.locate(to)]);
    if (!a || !b) throw new Error('adres niet gevonden op de kaart');
    const r = await this.fetch(`${this.osrmUrl}/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false`, { signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({})); const x = j.routes && j.routes[0];
    if (!r.ok || !x) throw new Error(`HTTP ${r.status}`);
    return { meters: x.distance, seconds: x.duration, source: 'OpenStreetMap' };
  }

  /** @returns {{km, min, source}} enkele rit: km op 0,1 en minuten naar boven afgerond */
  async between(from, to) {
    let x = null; let note = this.googleKey ? null : 'Er is geen Google-sleutel ingesteld.';
    // reden tonen (sleutel nooit): zo zie je in de cockpit wat er nog ontbreekt in Google Cloud
    if (this.googleKey) x = await this._google(from, to).catch((e) => { note = String(e.message).split(this.googleKey).join('…').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 220); console.warn('[route] Google:', note); return null; });
    if (!x) x = await this._osrm(from, to);
    return { km: Math.round(x.meters / 100) / 10, min: Math.ceil(x.seconds / 60), source: x.source, ...(x.source === 'Google Maps' ? {} : { note }) };
  }
}

module.exports = { RouteService };
