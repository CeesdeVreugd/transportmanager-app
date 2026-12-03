// Adres zoeken (V25): bedrijfsnaam of adres intypen en een suggestie
// aanklikken; de app vult straat, postcode, plaats, land (en telefoon) in.
//
// Bron:
//  - Google Maps (Places API New) als GOOGLE_MAPS_API_KEY is ingesteld:
//    vindt ook bedrijven op naam.
//  - Anders OpenRouteService (ORS_API_KEY, al in gebruik voor routes):
//    vooral adressen, minder bedrijfsnamen.
// De sleutels blijven op de server; de browser praat alleen met de app.
import dns from 'node:dns/promises';
import net from 'node:net';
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
        'X-Goog-FieldMask': 'id,displayName,formattedAddress,addressComponents,nationalPhoneNumber,internationalPhoneNumber,types,websiteUri',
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
    const website = /^https?:\/\//i.test(p.websiteUri || '') ? String(p.websiteUri).slice(0, 300) : '';
    return { ...d, regel: regelVan(d), website };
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
  if (url.pathname !== '/adres/zoek' && url.pathname !== '/adres/details' && url.pathname !== '/adres/website') return false;
  if (req.method !== 'GET') return h.stuurJson(res, 405, { fout: 'Niet toegestaan.' }), true;
  if (!(kan(gebruiker, 'relaties', LEZEN) || kan(gebruiker, 'ritbeheer', LEZEN) || kan(gebruiker, 'mijnwerk', LEZEN))) return h.stuurJson(res, 403, { fout: 'Geen toegang.' }), true;
  if (url.pathname === '/adres/website') {
    if (!kan(gebruiker, 'relaties', LEZEN) && !kan(gebruiker, 'ritbeheer', LEZEN)) return h.stuurJson(res, 403, { fout: 'Geen toegang.' }), true;
    if (!binnenLimiet(`website:${gebruiker.id}`, 20, 60e3)) return h.stuurJson(res, 429, { fout: 'Even rustig aan.' }), true;
    try {
      let website = String(url.searchParams.get('url') || '').trim();
      const land = String(url.searchParams.get('land') || '');
      // Knop "KvK- en btw-nummer ophalen": geen website bekend? Eerst via Google op naam (+ plaats).
      if (!website) {
        const naam = schoon(url.searchParams.get('naam'), 120);
        if (!naam) return h.stuurJson(res, 200, { kvk: '', btw: '', fout: 'Vul eerst de bedrijfsnaam of de website in.' }), true;
        if (!GOOGLE) return h.stuurJson(res, 200, { kvk: '', btw: '', fout: 'Vul de website in (zoeken op naam kan alleen met Google Maps).' }), true;
        const q = [naam, schoon(url.searchParams.get('plaats'), 80)].filter(Boolean).join(' ');
        const eerste = (await googleZoek(q, ''))[0];
        const det = eerste ? await googleDetails(eerste.id.slice(2), '') : null;
        if (!det || !det.website) return h.stuurJson(res, 200, { kvk: '', btw: '', fout: `Geen website gevonden voor "${q}". Vul de website in en probeer het opnieuw.` }), true;
        website = det.website;
      }
      if (!/^https?:\/\//i.test(website)) website = `https://${website}`;
      return h.stuurJson(res, 200, { ...(await nummersVanWebsite(website, land)), website }), true;
    } catch (fout) {
      console.error('[website]', fout.message);
      return h.stuurJson(res, 200, { kvk: '', btw: '', fout: 'Website kon niet worden doorzocht.' }), true;
    }
  }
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

// ---------------------------------------------------------------------------
// KvK- en btw-nummer van de website van een bedrijf (V26)
//
// De server haalt de homepage en een paar voor de hand liggende pagina's
// (contact, over ons, voorwaarden, colofon, impressum, privacy) op en zoekt
// daarin naar een KvK-nummer en een btw-nummer. Een gevonden btw-nummer wordt
// gratis gecontroleerd bij de EU (VIES). Alleen de nummers gaan terug naar de
// browser, nooit de inhoud van de pagina.
//
// Veiligheid (SSRF): alleen http(s) op poort 80/443, de hostnaam moet naar
// openbare IP-adressen wijzen (geen intern netwerk, localhost, link-local),
// redirects worden één voor één opnieuw gecontroleerd, max. 600 kB per
// pagina, 6 seconden per pagina en max. 6 pagina's.
// ---------------------------------------------------------------------------
function isOpenbaarIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80')) return false;
    if (l.startsWith('::ffff:')) return isOpenbaarIp(l.slice(7));
    return true;
  }
  return false;
}
async function controleerUrl(ruw) {
  let u;
  try {
    u = new URL(ruw);
  } catch {
    throw new Error('Ongeldige website.');
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('Ongeldige website.');
  if (u.port && !['80', '443'].includes(u.port)) throw new Error('Ongeldige poort.');
  if (net.isIP(u.hostname)) throw new Error('Alleen websites met een naam.');
  const adressen = await dns.lookup(u.hostname, { all: true });
  if (!adressen.length || !adressen.every((a) => isOpenbaarIp(a.address))) throw new Error('Website wijst naar een intern adres.');
  return u;
}
async function haalPagina(ruw) {
  let u = await controleerUrl(ruw);
  for (let stap = 0; stap < 4; stap++) {
    const t = metTimeout(6000);
    let r;
    try {
      r = await fetch(u, { redirect: 'manual', signal: t.signal, headers: { 'User-Agent': 'Mozilla/5.0 (TransportManager De Vreugd; bedrijfsgegevens)', Accept: 'text/html' } });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        u = await controleerUrl(new URL(r.headers.get('location'), u).toString());
        continue;
      }
      if (!r.ok || !/text\/html|application\/xhtml/i.test(r.headers.get('content-type') || '')) return { url: u, html: '' };
      // Max. 600 kB inlezen.
      const lezer = r.body.getReader();
      const delen = [];
      let grootte = 0;
      for (;;) {
        const { done, value } = await lezer.read();
        if (done) break;
        grootte += value.length;
        delen.push(value);
        if (grootte > 600 * 1024) {
          lezer.cancel().catch(() => {});
          break;
        }
      }
      return { url: u, html: Buffer.concat(delen.map((d) => Buffer.from(d))).toString('utf8') };
    } finally {
      t.klaar();
    }
  }
  return { url: u, html: '' };
}
function tekstVanHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n) < 65536 ? Number(n) : 32))
    .replace(/\s+/g, ' ');
}
const BTW_PATRONEN = [
  ['NL', /\bNL\s?(\d(?:[\s.]?\d){8})\s?B\s?(\d{2})\b/i, (m) => `NL${m[1].replace(/\D/g, '')}B${m[2]}`],
  ['BE', /\bBE\s?([01]?(?:[\s.]?\d){9})\b/i, (m) => `BE${m[1].replace(/\D/g, '').padStart(10, '0')}`],
  ['DE', /\bDE\s?(\d(?:[\s.]?\d){8})\b/, (m) => `DE${m[1].replace(/\D/g, '')}`],
  ['FR', /\bFR\s?([0-9A-HJ-NP-Z]{2})\s?(\d{3}[\s.]?\d{3}[\s.]?\d{3})\b/, (m) => `FR${m[1]}${m[2].replace(/\D/g, '')}`],
  ['LU', /\bLU\s?(\d{8})\b/, (m) => `LU${m[1]}`],
  ['AT', /\bATU\s?(\d{8})\b/, (m) => `ATU${m[1]}`],
  ['IT', /\bIT\s?(\d{11})\b/, (m) => `IT${m[1]}`],
  ['ES', /\bES\s?([A-Z0-9]\d{7}[A-Z0-9])\b/, (m) => `ES${m[1]}`],
  ['PL', /\bPL\s?(\d{10})\b/, (m) => `PL${m[1]}`],
  ['DK', /\bDK\s?(\d{8})\b/, (m) => `DK${m[1]}`],
];
const BTW_WOORD = /(btw|b\.t\.w|vat|ust|mwst|tva|iva|nip|moms|omzetbelasting|umsatzsteuer)/i;
function zoekBtw(tekst, land) {
  const kandidaten = [];
  for (const [cc, re, maak] of BTW_PATRONEN) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of tekst.matchAll(g)) {
      const omgeving = tekst.slice(Math.max(0, m.index - 60), m.index);
      // NL- en BE-nummers zijn herkenbaar genoeg; bij andere landen moet er "btw/vat/ust…" vlak voor staan.
      if (cc !== 'NL' && cc !== 'BE' && !BTW_WOORD.test(omgeving)) continue;
      kandidaten.push({ cc, nummer: maak(m).toUpperCase(), score: (BTW_WOORD.test(omgeving) ? 2 : 0) + (cc === land ? 1 : 0) });
    }
  }
  kandidaten.sort((a, b) => b.score - a.score);
  return kandidaten[0] ? kandidaten[0].nummer : '';
}
function zoekKvk(tekst) {
  const re = /(?:kvk|k\.v\.k\.?|kamer van koophandel|handelsregister|coc|chamber of commerce)[^0-9]{0,40}?(\d{2}[\s.]?\d{2}[\s.]?\d{2}[\s.]?\d{2})(?!\d)/gi;
  for (const m of tekst.matchAll(re)) {
    const n = m[1].replace(/\D/g, '');
    if (n.length === 8 && !/^0{8}$/.test(n)) return n;
  }
  return '';
}
const PAGINA_WOORDEN = /(contact|over-ons|overons|about|impressum|imprint|colofon|voorwaarden|terms|privacy|disclaimer|juridisch|legal|mentions)/i;
async function viesControle(btw) {
  const m = String(btw).match(/^([A-Z]{2})(.+)$/);
  if (!m) return null;
  const cc = m[1] === 'GR' ? 'EL' : m[1];
  const t = metTimeout(6000);
  try {
    const r = await fetch(`https://ec.europa.eu/taxation_customs/vies/rest-api/ms/${cc}/vat/${encodeURIComponent(m[2])}`, { signal: t.signal, headers: { Accept: 'application/json' } });
    if (!r.ok) return null;
    const j = await r.json();
    if (typeof j.isValid !== 'boolean') return null;
    const naam = j.name && j.name !== '---' ? schoon(j.name, 120) : '';
    return { geldig: j.isValid, naam };
  } catch {
    return null;
  } finally {
    t.klaar();
  }
}
export async function nummersVanWebsite(website, land) {
  const start = await controleerUrl(website);
  const bezocht = new Set();
  const wachtrij = [start.toString()];
  let kvk = '';
  let btw = '';
  let bron = '';
  const landCode = /^[A-Z]{2}$/.test(land) ? land : '';
  while (wachtrij.length && bezocht.size < 6 && !(kvk && btw)) {
    const adres = wachtrij.shift();
    if (bezocht.has(adres)) continue;
    bezocht.add(adres);
    let pagina;
    try {
      pagina = await haalPagina(adres);
    } catch {
      continue;
    }
    if (!pagina.html) continue;
    const tekst = tekstVanHtml(pagina.html);
    if (!kvk) {
      kvk = zoekKvk(tekst);
      if (kvk && !bron) bron = pagina.url.hostname;
    }
    if (!btw) {
      btw = zoekBtw(tekst, landCode);
      if (btw && !bron) bron = pagina.url.hostname;
    }
    // Vanaf de homepage: links naar contact/over ons/voorwaarden e.d. op dezelfde site.
    if (bezocht.size === 1) {
      const links = [...pagina.html.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)]
        .map((m) => {
          try {
            return new URL(m[1], pagina.url);
          } catch {
            return null;
          }
        })
        .filter((u) => u && u.hostname === pagina.url.hostname && PAGINA_WOORDEN.test(u.pathname))
        .map((u) => u.origin + u.pathname);
      const uniek = [...new Set(links)].sort((a, b) => Number(/contact/i.test(b)) - Number(/contact/i.test(a)));
      wachtrij.push(...uniek.slice(0, 5));
      if (!uniek.length) wachtrij.push(new URL('/contact', pagina.url).toString(), new URL('/impressum', pagina.url).toString());
    }
  }
  const vies = btw ? await viesControle(btw) : null;
  return { kvk, btw, bron, vies };
}
export const _test = { zoekKvk, zoekBtw, tekstVanHtml, isOpenbaarIp, controleerUrl };
