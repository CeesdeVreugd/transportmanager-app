// Centrale beveiligingshulpmiddelen: headers, CSRF-controle, IP-bepaling en
// een eenvoudige rate limiter (in geheugen, per container).

// ---- IP-adres van de bezoeker ----
// De app staat achter Nginx Proxy Manager. NPM zet X-Real-IP / X-Forwarded-For.
// We vertrouwen die headers alleen als de directe verbinding uit een privé-
// netwerk komt (de proxy), anders kan een bezoeker zelf een IP verzinnen.
function isPrive(ip) {
  return (
    !ip ||
    ip === '::1' ||
    ip.startsWith('127.') ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith('fc') ||
    ip.startsWith('fd') ||
    ip.startsWith('::ffff:127.') ||
    ip.startsWith('::ffff:10.') ||
    ip.startsWith('::ffff:192.168.') ||
    /^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}
export function clientIp(req) {
  const direct = req.socket?.remoteAddress || '';
  if (isPrive(direct)) {
    const echt = String(req.headers['x-real-ip'] || '').trim();
    if (echt) return echt.slice(0, 64);
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (fwd.length) return fwd[fwd.length - 1].slice(0, 64);
  }
  return direct.slice(0, 64);
}

// ---- Rate limiter ----
// limiet(sleutel, max, vensterMs) → true als de aanvraag nog mag.
const emmers = new Map();
export function binnenLimiet(sleutel, max, vensterMs) {
  const nu = Date.now();
  let e = emmers.get(sleutel);
  if (!e || e.tot < nu) {
    e = { n: 0, tot: nu + vensterMs };
    emmers.set(sleutel, e);
  }
  e.n += 1;
  return e.n <= max;
}
// Alleen kijken (niet ophogen): is de limiet voor deze sleutel al bereikt?
export function limietBereikt(sleutel, max) {
  const e = emmers.get(sleutel);
  return !!e && e.tot >= Date.now() && e.n >= max;
}
// Opruimen zodat de map niet onbeperkt groeit.
setInterval(() => {
  const nu = Date.now();
  for (const [k, e] of emmers) if (e.tot < nu) emmers.delete(k);
}, 5 * 60e3).unref();

// ---- Beveiligingsheaders ----
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  // Alleen eigen bestanden in een iframe (factuur-PDF, afgeschermde e-mail).
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

export function zetBeveiligingsHeaders(res, { https = false, pad = '' } = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(), payment=(), usb=(), interest-cohort=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Het logo in e-mails wordt door mailprogramma's van buitenaf geladen.
  res.setHeader('Cross-Origin-Resource-Policy', pad.startsWith('/img/') ? 'cross-origin' : 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

// ---- CSRF ----
// Elke schrijvende aanvraag (alles behalve GET/HEAD/OPTIONS) moet van de eigen
// site komen. Moderne browsers sturen Sec-Fetch-Site en Origin mee; ontbreken
// beide, dan valt de Referer terug. Zonder enige herkomst: weigeren.
export function herkomstToegestaan(req, appUrl) {
  const methode = req.method;
  if (methode === 'GET' || methode === 'HEAD' || methode === 'OPTIONS') return true;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const toegestaan = new Set();
  if (req.headers.host) toegestaan.add(String(req.headers.host).toLowerCase());
  if (appUrl) {
    try {
      toegestaan.add(new URL(appUrl).host.toLowerCase());
    } catch {
      /* ongeldige APP_URL */
    }
  }
  const bron = req.headers.origin || req.headers.referer;
  if (!bron || bron === 'null') return site === 'same-origin';
  try {
    return toegestaan.has(new URL(bron).host.toLowerCase());
  } catch {
    return false;
  }
}

// ---- Invoer opschonen ----
// Datums en tijden worden overal als tekst opgeslagen en later in pagina's
// getoond. Daarom laten we ze alleen door in het exacte formaat; al het
// andere wordt leeg. Zo kan via een datum- of tijdveld nooit HTML of script
// in de database belanden.
export function schoonDatum(waarde) {
  const s = String(waarde ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : '';
}
export function schoonTijd(waarde) {
  const s = String(waarde ?? '').trim();
  const m = s.match(/^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
  return m ? `${m[1]}:${m[2]}` : '';
}
const DATUM_VELD = /^(datum|van|tot|vervaldatum)$|_datum$/;
const TIJD_VELD = /(^|_)tijd$|^tijd_|_aankomst$|_vertrek$|^stop_van$|^stop_tot$|^tijdvenster_/;
export function schoonVeld(naam, waarde) {
  if (DATUM_VELD.test(naam)) return schoonDatum(waarde);
  if (TIJD_VELD.test(naam)) return schoonTijd(waarde);
  // Stuurtekens (behalve tab/regeleinde) weghalen en de lengte begrenzen.
  return String(waarde).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, 5000);
}
export function schoonParams(params) {
  const schoon = new URLSearchParams();
  for (const [k, v] of params) schoon.append(k, schoonVeld(k, v));
  return schoon;
}
