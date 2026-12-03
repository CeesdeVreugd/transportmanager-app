// Adres zoeken (V25): bedrijfsnaam of adres intypen en een suggestie
// aanklikken; de app vult straat, postcode, plaats, land (en telefoon) in.
//
// Bron:
//  - Google Maps (Places API New) als GOOGLE_MAPS_API_KEY is ingesteld:
//    vindt ook bedrijven op naam.
//  - Anders OpenRouteService (ORS_API_KEY, al in gebruik voor routes):
//    vooral adressen, minder bedrijfsnamen.
// De sleutels blijven op de server; de browser praat alleen met de app.
import { kan, LEZEN } from './rechten.js';
import { binnenLimiet } from './beveiliging.js';

const GOOGLE = process.env.GOOGLE_MAPS_API_KEY || '';
const ORS = process.env.ORS_API_KEY || '';

export const adresZoekenActief = () => Boolean(GOOGLE || ORS);
export const adresBron = () => (GOOGLE ? 'Google Maps' : ORS ? 'OpenRouteService' : '');

const ISO3_NAAR_2 = {
  NLD: 'NL', BEL: 'BE', DEU: 'DE', FRA: 'FR', LUX: 'LU', ITA: 'IT', ESP: 'ES', AUT: 'AT', POL: 'PL', CZE: 'CZ', DNK: 'DK', SWE: 'SE',
  GBR: 'GB', CHE: 'CH', NOR: 'NO', PRT: 'PT', IRL: 'IE', FIN: 'FI', HUN: 'HU', SVK: 'SK', SVN: 'SI', HRV: 'HR', ROU: 'RO', BGR: 'BG', GRC: 'GR', LTU: 'LT', LVA: 'LV', EST: 'EE',
};

function metTimeout(ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, klaar: () => clearTimeout(t) };
}
const schoon = (s, n = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

/** Eén regel voor laad-/losadressen: "Naam, Straat 1, 1234 AB Plaats (DE)". */
function regelVan(d) {
  const delen = [d.naam && d.naam !== d.adres ? d.naam : '', d.adres, [d.postcode, d.plaats].filter(Boolean).join(' ')].filter(Boolean);
  return `${delen.join(', ')}${d.land && d.land !== 'NL' ? ` (${d.land})` : ''}`;
}

// ---- Google Places (New) ----
async function googleZoek(q, sessie) {
  const t = metTimeout(6000);
  try {
    const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GOOGLE },
      body: JSON.stringify({ input: q, languageCode: 'nl', ...(sessie ? { sessionToken: sessie } : {}) }),
      signal: t.signal,
    });
    if (!r.ok) throw new Error(`Google ${r.status}`);
    const j = await r.json();
    return (j.suggestions || [])
      .map((s) => s.placePrediction)
      .filter(Boolean)
      .slice(0, 6)
      .map((p) => ({
        id: `g:${p.placeId}`,
        titel: schoon(p.structuredFormat?.mainText?.text || p.text?.text, 120),
        sub: schoon(p.structuredFormat?.secondaryText?.text, 160),
      }));
  } finally {
    t.klaar();
  }
}
async function googleDetails(placeId, sessie) {
  if (!/^[\w-]{10,300}$/.test(placeId)) throw new Error('Ongeldige plaats.');
  const t = metTimeout(6000);
  try {
    const url = new URL(`https://places.googleapis.com/v1/places/${placeId}`);
    url.searchParams.set('languageCode', 'nl');
    if (sessie) url.searchParams.set('sessionToken', sessie);
    const r = await fetch(url, {
      headers: {
        'X-Goog-Api-Key': GOOGLE,
        'X-Goog-FieldMask': 'id,displayName,formattedAddress,addressComponents,nationalPhoneNumber,internationalPhoneNumber,types',
      },
      signal: t.signal,
    });
    if (!r.ok) throw new Error(`Google ${r.status}`);
    const p = await r.json();
    const comp = (type, kort = false) => {
      const c = (p.addressComponents || []).find((x) => (x.types || []).includes(type));
      return c ? (kort ? c.shortText : c.longText) : '';
    };
    const straat = comp('route');
    const nummer = comp('street_number');
    const land = (comp('country', true) || '').toUpperCase();
    const isBedrijf = (p.types || []).some((x) => !['street_address', 'route', 'premise', 'subpremise', 'geocode', 'postal_code', 'locality', 'political'].includes(x));
    const d = {
      naam: isBedrijf ? schoon(p.displayName?.text, 120) : '',
      adres: schoon([straat, nummer].filter(Boolean).join(' ') || p.formattedAddress?.split(',')[0], 200),
      postcode: schoon(comp('postal_code'), 12),
      plaats: schoon(comp('locality') || comp('postal_town') || comp('administrative_area_level_2'), 80),
      land: /^[A-Z]{2}$/.test(land) ? land : '',
      telefoon: schoon(land === 'NL' ? p.nationalPhoneNumber || p.internationalPhoneNumber : p.internationalPhoneNumber || p.nationalPhoneNumber, 40),
    };
    return { ...d, regel: regelVan(d) };
  } finally {
    t.klaar();
  }
}

// ---- OpenRouteService (Pelias) ----
async function orsZoek(q) {
  const t = metTimeout(6000);
  try {
    const url = new URL('https://api.openrouteservice.org/geocode/autocomplete');
    url.searchParams.set('api_key', ORS);
    url.searchParams.set('text', q);
    url.searchParams.set('size', '6');
    url.searchParams.set('lang', 'nl');
    const r = await fetch(url, { signal: t.signal });
    if (!r.ok) throw new Error(`ORS ${r.status}`);
    const j = await r.json();
    return (j.features || []).slice(0, 6).map((f) => {
      const p = f.properties || {};
      const land = (p.country_code || ISO3_NAAR_2[p.country_a] || '').toUpperCase();
      const adres = [p.street, p.housenumber].filter(Boolean).join(' ');
      const isAdres = p.layer === 'address' || p.layer === 'street';
      const d = {
        naam: isAdres ? '' : schoon(p.name, 120),
        adres: schoon(adres || (isAdres ? p.name : ''), 200),
        postcode: schoon(p.postalcode, 12),
        plaats: schoon(p.locality || p.localadmin || p.county, 80),
        land: /^[A-Z]{2}$/.test(land) ? land : '',
        telefoon: '',
      };
      d.regel = regelVan(d);
      // Alles zit al in de suggestie: de details reizen mee in het id.
      return { id: `o:${Buffer.from(JSON.stringify(d)).toString('base64url')}`, titel: schoon(p.name, 120), sub: schoon(p.label, 160) };
    });
  } finally {
    t.klaar();
  }
}

/** Routes /adres/zoek?q=…&s=… en /adres/details?id=…&s=… (JSON). */
export async function behandelAdres(req, res, url, gebruiker, h) {
  if (url.pathname !== '/adres/zoek' && url.pathname !== '/adres/details') return false;
  if (req.method !== 'GET') return h.stuurJson(res, 405, { fout: 'Niet toegestaan.' }), true;
  if (!(kan(gebruiker, 'relaties', LEZEN) || kan(gebruiker, 'ritbeheer', LEZEN) || kan(gebruiker, 'mijnwerk', LEZEN))) return h.stuurJson(res, 403, { fout: 'Geen toegang.' }), true;
  if (!adresZoekenActief()) return h.stuurJson(res, 200, { actief: false, resultaten: [] }), true;
  if (!binnenLimiet(`adres:${gebruiker.id}`, 120, 60e3)) return h.stuurJson(res, 429, { fout: 'Even rustig aan.' }), true;
  const sessie = /^[\w-]{8,64}$/.test(url.searchParams.get('s') || '') ? url.searchParams.get('s') : '';
  try {
    if (url.pathname === '/adres/zoek') {
      const q = schoon(url.searchParams.get('q'), 120);
      if (q.length < 3) return h.stuurJson(res, 200, { actief: true, resultaten: [] }), true;
      const resultaten = GOOGLE ? await googleZoek(q, sessie) : await orsZoek(q);
      return h.stuurJson(res, 200, { actief: true, bron: adresBron(), resultaten }), true;
    }
    const id = String(url.searchParams.get('id') || '');
    if (id.startsWith('o:')) {
      const d = JSON.parse(Buffer.from(id.slice(2, 4000), 'base64url').toString('utf8'));
      const veilig = Object.fromEntries(['naam', 'adres', 'postcode', 'plaats', 'land', 'telefoon', 'regel'].map((k) => [k, schoon(d[k], 300)]));
      return h.stuurJson(res, 200, veilig), true;
    }
    if (id.startsWith('g:') && GOOGLE) return h.stuurJson(res, 200, await googleDetails(id.slice(2), sessie)), true;
    return h.stuurJson(res, 400, { fout: 'Onbekend adres.' }), true;
  } catch (fout) {
    console.error('[adres]', fout.message);
    return h.stuurJson(res, 502, { fout: 'Adres zoeken lukt nu niet.' }), true;
  }
}
