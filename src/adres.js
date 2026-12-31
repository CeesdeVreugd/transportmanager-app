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
// Gemini met Google Search: eigen sleutel, of anders de Maps-sleutel (als daar de Generative Language API aan staat).
const GEMINI = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = /^[\w.-]{3,60}$/.test(process.env.GEMINI_MODEL || '') ? process.env.GEMINI_MODEL : 'gemini-flash-latest';
export const googleNummersActief = () => Boolean(GEMINI);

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
    const naam = schoon(url.searchParams.get('naam'), 120);
    const plaats = schoon(url.searchParams.get('plaats'), 80);
    const land = String(url.searchParams.get('land') || '');
    let website = String(url.searchParams.get('url') || '').trim();
    if (!naam && !website) return h.stuurJson(res, 200, { kvk: '', btw: '', fout: 'Vul eerst de bedrijfsnaam of de website in.' }), true;
    let uitkomst = { kvk: '', btw: '', bron: '', vies: null };
    // 1. Website van het bedrijf (gratis). Geen website bekend? Eerst via Google Maps op naam + plaats.
    try {
      if (!website && naam && GOOGLE) {
        const eerste = (await googleZoek([naam, plaats].filter(Boolean).join(' '), ''))[0];
        const det = eerste ? await googleDetails(eerste.id.slice(2), '') : null;
        if (det && det.website) website = det.website;
      }
      if (website) {
        if (!/^https?:\/\//i.test(website)) website = `https://${website}`;
        uitkomst = await nummersVanWebsite(website, land);
      }
    } catch (fout) {
      console.error('[website]', fout.message);
      if (website) uitkomst.doorzocht = [{ pad: website, status: verbindingsFout(fout) }];
    }
    const via = { kvk: uitkomst.kvk ? 'website' : '', btw: uitkomst.btw ? 'website' : '', email: uitkomst.email ? 'website' : '' };
    // 2. Wat nog ontbreekt: vragen aan Google (Gemini met Google Search).
    let bronnen = [];
    if ((!uitkomst.kvk || !uitkomst.btw || !uitkomst.email) && naam && GEMINI) {
      try {
        const g = await nummersViaGoogleZoeken(naam, plaats, land);
        bronnen = g.bronnen;
        if (!uitkomst.kvk && g.kvk) {
          uitkomst.kvk = g.kvk;
          via.kvk = 'google';
        }
        if (!uitkomst.btw && g.btw) {
          uitkomst.btw = g.btw;
          via.btw = 'google';
          uitkomst.vies = await viesControle(g.btw);
        }
        if (!uitkomst.email && g.email) {
          uitkomst.email = g.email;
          via.email = 'google';
        }
        if (g.naam) uitkomst.statutaireNaam = g.naam;
      } catch (fout) {
        console.error('[gemini]', fout.message);
      }
    }
    if (!uitkomst.kvk && !uitkomst.btw && !uitkomst.email) {
      return (
        h.stuurJson(res, 200, {
          kvk: '',
          btw: '',
          website,
          fout: website
            ? `Geen KvK-nummer, btw-nummer of e-mailadres gevonden${GEMINI ? ' (website en Google)' : ' op de website'}.${
                uitkomst.doorzocht && uitkomst.doorzocht.length
                  ? ` Doorzocht: ${uitkomst.doorzocht.map((d) => `${d.pad}${d.status && d.status !== 200 ? ` (${d.status})` : ''}`).join(', ')}.`
                  : ' De website kon niet worden geopend.'
              }`
            : `Geen website gevonden voor "${naam}". Vul de website in.`,
        }),
        true
      );
    }
    return h.stuurJson(res, 200, { ...uitkomst, website, via, bronnen }), true;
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
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 192 && b === 0) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || /^fe[89ab]/.test(l) || l.startsWith('ff') || l.startsWith('64:ff9b') || l.startsWith('2001:db8')) return false;
    if (l.startsWith('::ffff:')) return isOpenbaarIp(l.slice(7));
    return true;
  }
  return false;
}
// Leesbare reden bij een mislukte verbinding (in plaats van "fetch failed").
function verbindingsFout(fout) {
  const code = (fout && fout.cause && (fout.cause.code || fout.cause.name)) || (fout && fout.code) || (fout && fout.name) || '';
  const uitleg = {
    ECONNREFUSED: 'verbinding geweigerd',
    ECONNRESET: 'verbinding verbroken',
    ETIMEDOUT: 'geen antwoord',
    UND_ERR_CONNECT_TIMEOUT: 'geen antwoord (mogelijk draait de website op dezelfde server als de app)',
    EHOSTUNREACH: 'server onbereikbaar',
    ENETUNREACH: 'netwerk onbereikbaar',
    ENOTFOUND: 'website bestaat niet',
    EAI_AGAIN: 'adres kon niet worden opgezocht',
    AbortError: 'te traag (meer dan 6 seconden)',
    CERT_HAS_EXPIRED: 'beveiligingscertificaat verlopen',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'beveiligingscertificaat ongeldig',
    ERR_TLS_CERT_ALTNAME_INVALID: 'beveiligingscertificaat hoort bij een andere website',
  }[code];
  return uitleg ? `${uitleg}${code && !uitleg.includes(code) ? `, ${code}` : ''}` : fout && fout.message && fout.message !== 'fetch failed' ? fout.message : code || 'website niet bereikbaar';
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
      // Als een gewone browser, anders weigeren sommige websites (beveiligingsplugins, Cloudflare).
      r = await fetch(u, {
        redirect: 'manual',
        signal: t.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'nl-NL,nl;q=0.9,en;q=0.7',
        },
      });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        u = await controleerUrl(new URL(r.headers.get('location'), u).toString());
        continue;
      }
      if (!r.ok) return { url: u, html: '', status: r.status };
      if (!/text\/html|application\/xhtml|text\/plain/i.test(r.headers.get('content-type') || 'text/html')) return { url: u, html: '', status: 'geen html' };
      // Max. 600 kB inlezen.
      const lezer = r.body.getReader();
      const delen = [];
      let grootte = 0;
      for (;;) {
        const { done, value } = await lezer.read();
        if (done) break;
        grootte += value.length;
        delen.push(value);
        // Max. 3 MB: moderne websites zijn groot en de footer (KvK/btw) staat onderaan.
        if (grootte > 3 * 1024 * 1024) {
          lezer.cancel().catch(() => {});
          break;
        }
      }
      return { url: u, html: Buffer.concat(delen.map((d) => Buffer.from(d))).toString('utf8'), status: r.status };
    } finally {
      t.klaar();
    }
  }
  return { url: u, html: '', status: 'te veel doorverwijzingen' };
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
  const re = /(?:kvk|k\.v\.k\.?|kamer van koophandel|handelsregister|coc|chamber of commerce)[^0-9]{0,60}?(\d{2}[\s.]?\d{2}[\s.]?\d{2}[\s.]?\d{2})(?!\d)/gi;
  for (const m of tekst.matchAll(re)) {
    const n = m[1].replace(/\D/g, '');
    if (n.length === 8 && !/^0{8}$/.test(n)) return n;
  }
  return '';
}
// ---- E-mailadres van de website ----
const EMAIL_RE = /[A-Z0-9._%+-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63})*\.[A-Z]{2,24}/gi;
// Cloudflare verbergt e-mailadressen ("email protection"): data-cfemail of /cdn-cgi/l/email-protection#…
function cloudflareEmails(html) {
  const uit = [];
  for (const m of String(html).matchAll(/(?:data-cfemail=["']|email-protection#)([0-9a-f]{6,200})/gi)) {
    const hex = m[1];
    const sleutel = parseInt(hex.slice(0, 2), 16);
    let t = '';
    for (let i = 2; i < hex.length; i += 2) t += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ sleutel);
    if (t.includes('@')) uit.push(t);
  }
  return uit;
}
function zoekEmails(html, tekst) {
  const uitMailto = [...String(html).matchAll(/mailto:([^"'?>\s]+)/gi)].map((m) => {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  });
  // Ook "info [at] bedrijf [dot] nl" en "info(at)bedrijf.nl".
  const ontward = String(tekst).replace(/\s*[\[(]\s*(at|apenstaartje)\s*[\])]\s*/gi, '@').replace(/\s*[\[(]\s*(dot|punt)\s*[\])]\s*/gi, '.');
  return [...uitMailto, ...cloudflareEmails(html), ...(ontward.match(EMAIL_RE) || [])]
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/.test(e) && !/\.(png|jpe?g|gif|svg|webp)$/.test(e) && !/(example\.|sentry|wixpress|domain\.|email\.com$|@2x)/.test(e));
}
function kiesEmail(lijst, host) {
  const uniek = [...new Set(lijst)];
  if (!uniek.length) return '';
  const domein = String(host || '').replace(/^www\./, '').toLowerCase();
  const zelfde = (e) => domein && (e.endsWith(`@${domein}`) || e.endsWith(`.${domein}`));
  const algemeen = /^(info|contact|office|mail|algemeen|hallo|hello|post|kantoor|administratie|sales|verkoop|planning|transport)@/;
  return uniek.find((e) => zelfde(e) && algemeen.test(e)) || uniek.find((e) => zelfde(e)) || uniek.find((e) => algemeen.test(e)) || uniek[0];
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
  const emails = [];
  const doorzocht = [];
  const landCode = /^[A-Z]{2}$/.test(land) ? land : '';
  while (wachtrij.length && bezocht.size < 8 && !(kvk && btw && emails.length)) {
    const adres = wachtrij.shift();
    if (bezocht.has(adres)) continue;
    bezocht.add(adres);
    let pagina;
    try {
      pagina = await haalPagina(adres);
    } catch (fout) {
      doorzocht.push({ pad: adres, status: verbindingsFout(fout) });
      // Homepage onbereikbaar of certificaat alleen geldig voor de naam met/zonder "www."? Dan de andere variant proberen.
      if (bezocht.size <= 2 && !wachtrij.length) {
        try {
          const u = new URL(adres);
          if (!u.pathname || u.pathname === '/') {
            u.hostname = u.hostname.startsWith('www.') ? u.hostname.slice(4) : `www.${u.hostname}`;
            if (!bezocht.has(u.toString())) wachtrij.push(u.toString());
          }
        } catch {
          /* laat */
        }
      }
      continue;
    }
    doorzocht.push({ pad: pagina.url.pathname || '/', status: pagina.status || '' });
    if (!pagina.html) continue;
    const tekst = tekstVanHtml(pagina.html);
    emails.push(...zoekEmails(pagina.html, tekst));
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
  if (!kvk && !btw) console.log('[website] niets gevonden op', start.hostname, JSON.stringify(doorzocht));
  return { kvk, btw, bron, vies, email: kiesEmail(emails, start.hostname), doorzocht, host: start.hostname };
}
// ---------------------------------------------------------------------------
// KvK- en btw-nummer via Google (Gemini met "Grounding with Google Search").
// Het antwoord moet in een vast formaat; alles wordt daarna gecontroleerd
// (KvK = 8 cijfers, btw volgens de bekende patronen + EU-controle).
// ---------------------------------------------------------------------------
async function nummersViaGoogleZoeken(naam, plaats, land) {
  const vraag =
    `Zoek met Google Search het KvK-nummer (Kamer van Koophandel, 8 cijfers) en het btw-nummer ` +
    `(btw-identificatienummer of VAT-nummer met landcode) van dit bedrijf: "${naam}"${plaats ? ` in ${plaats}` : ''}${land && land !== 'NL' ? ` (land ${land})` : ''}.\n` +
    'Zoek ook het algemene e-mailadres van het bedrijf (bijv. info@...).\n' +
    'Antwoord met precies deze vier regels en verder niets:\nKVK: <8 cijfers of ONBEKEND>\nBTW: <btw-nummer met landcode of ONBEKEND>\nNAAM: <statutaire naam of ONBEKEND>\nEMAIL: <algemeen e-mailadres of ONBEKEND>\n' +
    'Verzin niets. Weet je het niet zeker, schrijf dan ONBEKEND. Geef niet het KvK-nummer van een ander bedrijf.';
  const t = metTimeout(20000);
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: vraag }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0 } }),
      signal: t.signal,
    });
    if (!r.ok) throw new Error(`Gemini ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const j = await r.json();
    const kand = (j.candidates || [])[0] || {};
    const tekst = ((kand.content || {}).parts || []).map((p) => p.text || '').join('\n');
    const regel = (k) => ((tekst.match(new RegExp(`^\\s*\\**${k}\\**\\s*:\\s*(.+)$`, 'im')) || [])[1] || '').replace(/[*`]/g, '').trim();
    const kvkRuw = regel('KVK').replace(/[\s.]/g, '');
    const kvk = /^\d{8}$/.test(kvkRuw) ? kvkRuw : '';
    const btw = zoekBtw(`btw ${regel('BTW')}`, /^[A-Z]{2}$/.test(land) ? land : '');
    const naamGoed = regel('NAAM');
    const bronnen = (((kand.groundingMetadata || {}).groundingChunks) || [])
      .map((c) => c.web)
      .filter(Boolean)
      .slice(0, 4)
      .map((w) => schoon(w.title || w.uri, 80));
    const email = (regel('EMAIL').match(EMAIL_RE) || [])[0] || '';
    return { kvk, btw, email: email.toLowerCase(), naam: /onbekend/i.test(naamGoed) ? '' : schoon(naamGoed, 120), bronnen: [...new Set(bronnen)] };
  } finally {
    t.klaar();
  }
}

export const _test = { zoekKvk, zoekBtw, tekstVanHtml, isOpenbaarIp, controleerUrl, zoekEmails, kiesEmail };
