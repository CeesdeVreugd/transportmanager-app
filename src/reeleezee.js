// Reeleezee REST API-koppeling (V78).
//
// Documentatie: https://portal.reeleezee.nl/api/v1/Help. Inloggen met HTTP Basic
// (dezelfde gebruiker als de webapp). Nieuwe records maak je met PUT op een
// zelfgekozen GUID. Reeleezee staat ±60 aanroepen per minuut toe en blokkeert
// een login 10 minuten na 3 mislukte schrijfacties binnen een minuut. Daarom:
// aanroepen één voor één met ruim een seconde ertussen, nooit automatisch
// opnieuw proberen, en na 2 mislukte schrijfacties binnen een minuut stoppen.
import { randomUUID } from 'node:crypto';
import { appInstelling, zetAppInstelling } from './db.js';
import { versleutel, ontsleutel } from './inloggen.js';

export const RLZ_BASIS = (process.env.REELEEZEE_API_URL || 'https://portal.reeleezee.nl/api/v1').replace(/\/+$/, '');
const TUSSENPOZE_MS = Number(process.env.REELEEZEE_TUSSENPOZE_MS || 1100);

let laatsteAanroep = 0;
let keten = Promise.resolve();
const mislukteSchrijf = [];

export function rlzInlog() {
  const gebruiker = appInstelling('rlz_gebruiker');
  const wachtwoord = ontsleutel(appInstelling('rlz_wachtwoord') || '');
  return gebruiker && wachtwoord ? { gebruiker, wachtwoord } : null;
}
export function rlzZetInlog(gebruiker, wachtwoord) {
  zetAppInstelling('rlz_gebruiker', String(gebruiker || '').trim().slice(0, 200) || null);
  if (wachtwoord) zetAppInstelling('rlz_wachtwoord', versleutel(String(wachtwoord).slice(0, 200)));
}
export function rlzOntkoppel() {
  for (const k of ['rlz_gebruiker', 'rlz_wachtwoord', 'rlz_admin_id', 'rlz_admin_naam', 'rlz_cache', 'rlz_auto']) zetAppInstelling(k, null);
}
export const rlzAdmin = () => appInstelling('rlz_admin_id') || '';
export const rlzIngesteld = () => !!(rlzInlog() && rlzAdmin());
export function rlzCache() {
  try {
    return JSON.parse(appInstelling('rlz_cache') || '{}') || {};
  } catch {
    return {};
  }
}
function zetCache(deel) {
  zetAppInstelling('rlz_cache', JSON.stringify({ ...rlzCache(), ...deel, bijgewerkt: new Date().toISOString() }));
}

// Leesbare foutmelding uit een Reeleezee-antwoord.
function foutTekst(status, data, tekst) {
  if (status === 401 || status === 403) return 'Inloggen bij Reeleezee mislukt: gebruikersnaam/wachtwoord onjuist of geen API-rechten (abonnement).';
  if (status === 429) return 'Reeleezee: te veel aanroepen. Wacht een minuut en probeer het opnieuw.';
  // Een HTML-foutpagina (bijv. 404 van de website) niet als tekst tonen.
  if (!data && /<html|<!doctype|<body|\{\s*margin:/i.test(String(tekst || ''))) return `Reeleezee (${status}): ${status === 404 ? 'dit adres bestaat niet' : status === 405 ? 'deze handeling is hier niet toegestaan' : 'foutpagina'}`;
  const delen = [];
  const pak = (x) => {
    if (!x) return;
    if (typeof x === 'string') delen.push(x);
    else if (Array.isArray(x)) x.forEach(pak);
    else if (typeof x === 'object') {
      if (x.Message || x.message) delen.push(x.Message || x.message);
      if (x.ExceptionMessage) delen.push(x.ExceptionMessage);
      if (x.error_description) delen.push(x.error_description);
      if (x.ModelState) Object.values(x.ModelState).forEach(pak);
      if (x.error && typeof x.error === 'object') pak(x.error);
    }
  };
  pak(data);
  const t = [...new Set(delen.filter(Boolean))].join(' ').trim() || String(tekst || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return `Reeleezee (${status}): ${t.slice(0, 600) || 'onbekende fout'}`;
}

// Eén aanroep naar Reeleezee, netjes in de rij.
export function rlzVraag(methode, pad, body, inlog = rlzInlog(), opties = {}) {
  const schrijf = methode !== 'GET';
  const uitvoeren = async () => {
    if (!inlog) return { ok: false, status: 0, tekst: 'Reeleezee-koppeling is niet ingesteld (Facturatie → Instellingen).' };
    const nu = Date.now();
    while (mislukteSchrijf.length && nu - mislukteSchrijf[0] > 60000) mislukteSchrijf.shift();
    if (schrijf && mislukteSchrijf.length >= 2)
      return { ok: false, status: 0, tekst: 'Twee mislukte opdrachten aan Reeleezee binnen een minuut. Wacht een minuut voordat je het opnieuw probeert (anders blokkeert Reeleezee de login 10 minuten).' };
    const wacht = laatsteAanroep + TUSSENPOZE_MS - Date.now();
    if (wacht > 0) await new Promise((r) => setTimeout(r, wacht));
    let antwoord;
    try {
      antwoord = await fetch(RLZ_BASIS + pad, {
        method: methode,
        headers: {
          Authorization: `Basic ${Buffer.from(`${inlog.gebruiker}:${inlog.wachtwoord}`).toString('base64')}`,
          Accept: opties.accept || 'application/json',
          'Content-Type': opties.contentType || 'application/json; charset=utf-8',
          'Accept-Language': 'nl-NL',
          ...(opties.headers || {}),
        },
        body: opties.ruw !== undefined ? opties.ruw : body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(Number(process.env.REELEEZEE_TIMEOUT_MS || 25000)),
        redirect: 'error',
      });
    } catch (fout) {
      laatsteAanroep = Date.now();
      return { ok: false, status: 0, tekst: `Reeleezee niet bereikbaar: ${fout.message}` };
    }
    laatsteAanroep = Date.now();
    if (opties.binair && antwoord.ok) {
      const buf = Buffer.from(await antwoord.arrayBuffer().catch(() => new ArrayBuffer(0)));
      return { ok: true, status: antwoord.status, buf, type: antwoord.headers.get('content-type') || '' };
    }
    const tekst = await antwoord.text().catch(() => '');
    let data = null;
    try {
      data = tekst ? JSON.parse(tekst) : null;
    } catch {
      data = null;
    }
    if (!antwoord.ok && schrijf) mislukteSchrijf.push(Date.now());
    return { ok: antwoord.ok, status: antwoord.status, data, tekst: antwoord.ok ? '' : foutTekst(antwoord.status, data, tekst) };
  };
  const p = keten.then(uitvoeren, uitvoeren);
  keten = p.catch(() => {});
  return p;
}

const items = (data) => (Array.isArray(data) ? data : data && Array.isArray(data.value) ? data.value : []);

// Lijst ophalen; probeert alternatieve paden (namen verschillen per versie).
async function lijst(paden, inlog) {
  let laatste = null;
  for (const pad of paden) {
    const r = await rlzVraag('GET', pad, undefined, inlog);
    if (r.ok) return { ok: true, items: items(r.data) };
    laatste = r;
    if (r.status === 401 || r.status === 403 || r.status === 0) break;
  }
  return { ok: false, items: [], tekst: laatste ? laatste.tekst : 'Onbekende fout' };
}

// Reeleezee geeft percentages soms als fractie (0.21 = 21%).
const breuk = (n) => (n > 0 && n < 1 ? Math.round(n * 10000) / 100 : n);
// Percentage van een btw-tarief: uit een getalveld, anders uit de naam ("(21%)").
function rlzPercentage(x) {
  for (const v of [x.Percentage, x.Rate, x.VatPercentage, x.CurrentPeriodicVatRate && x.CurrentPeriodicVatRate.Percentage]) {
    if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) return breuk(Number(v));
  }
  const m = String(x.Description || x.Name || '').match(/(\d+(?:[.,]\d+)?)\s*%/);
  return m ? breuk(Number(m[1].replace(',', '.'))) : null;
}

export async function rlzAdministraties(inlog = rlzInlog()) {
  const r = await lijst(['/Administrations'], inlog);
  if (!r.ok) return r;
  const admins = r.items.map((a) => ({ id: a.id, naam: a.Name || a.Description || a.CompanyName || a.id }));
  zetCache({ admins });
  return { ok: true, items: admins };
}

// Btw-tarieven en grootboekrekeningen van de gekozen administratie ophalen.
export async function rlzLijstenVerversen(admin = rlzAdmin()) {
  if (!admin) return { ok: false, tekst: 'Kies eerst een administratie.' };
  const a = encodeURIComponent(admin);
  const t = await lijst([`/${a}/TaxRates`, `/${a}/VatRates`]);
  if (!t.ok) return t;
  const tarieven = t.items.map((x) => ({
    id: x.id,
    naam: x.Description || x.Name || (x.DescriptionTranslations && Object.values(x.DescriptionTranslations)[0]) || x.id,
    pct: rlzPercentage(x),
    verlegd: !!x.IsRelayed || /verlegd/i.test(x.Description || x.Name || ''),
    vrij: !!x.IsExcempt || /vrijgesteld|geen btw/i.test(x.Description || x.Name || ''),
  }));
  const gb = await rlzGrootboekOphalen();
  const rekeningen = gb.ok ? gb.rekeningen.filter((x) => !x.gearchiveerd) : [];
  zetCache({ tarieven, rekeningen, rekeningenFout: gb.ok ? '' : gb.tekst });
  return { ok: true, tarieven, rekeningen, rekeningenFout: gb.ok ? '' : gb.tekst };
}

// Voorstel: welk Reeleezee-tarief hoort bij welke btw-code van de app.
export function rlzTariefVoorstel(code, tarieven) {
  tarieven = tarieven || [];
  const pct = (x) => (x.pct === null || x.pct === undefined ? NaN : Number(x.pct));
  tarieven = tarieven
    .filter((x) => !/zelf|specific|handmatig|buitenland|\beu\b|ex.?eu|import|export|vooruit|achteraf|auto/i.test(x.naam))
    .sort((x, y) => (/^nl\b/i.test(y.naam) ? 1 : 0) - (/^nl\b/i.test(x.naam) ? 1 : 0));
  if (code === 'verlegd') return (tarieven.find((x) => x.verlegd) || {}).id || '';
  if (code === 'vrij') return (tarieven.find((x) => x.vrij) || {}).id || '';
  const doel = { hoog: 21, laag: 9, nul: 0 }[code];
  return (tarieven.find((x) => pct(x) === doel && !x.verlegd && !x.vrij) || {}).id || '';
}

// ---- Relaties (klanten) ----
// Naam vergelijkbaar maken: kleine letters, zonder leestekens en rechtsvorm.
export function rlzNaamSleutel(naam) {
  return String(naam || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' en ')
    .replace(/\b(b\.?\s?v\.?|n\.?\s?v\.?|v\.?\s?o\.?\s?f\.?|gmbh|ltd|limited|bvba|sarl|s\.?a\.?|co\.? ?kg|kg|ag|vof|holding)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
const kvkSleutel = (k) => String(k || '').replace(/\D/g, '').replace(/^0+/, '');
const pcSleutel = (p) => String(p || '').replace(/\s+/g, '').toUpperCase();

// FullAddress = "Straat 1\n4051 CA  OCHTEN" (NL) of "47051  DUISBURG" (buitenland).
function postcodeUitAdres(vol) {
  const regel = String(vol || '').split('\n')[1] || '';
  const nl = regel.match(/\b(\d{4}\s?[A-Z]{2})\b/);
  if (nl) return nl[1];
  const m = regel.match(/^\s*([A-Z0-9][A-Z0-9 -]{2,9}?)\s{2,}/i);
  return m ? m[1].trim() : '';
}
/** Alle klanten uit Reeleezee ophalen (in pagina's) en bewaren. */
export const RLZ_PAD = { klant: 'Customers', leverancier: 'Vendors' };
const CACHE_SLEUTEL = { klant: 'klanten', leverancier: 'leveranciers' };
export async function rlzKlantenOphalen(soort = 'klant') {
  const a = encodeURIComponent(rlzAdmin());
  const alle = [];
  for (let skip = 0; skip < 5000; skip += 500) {
    const r = await rlzVraag('GET', `/${a}/${RLZ_PAD[soort]}?$top=500&$skip=${skip}`);
    if (!r.ok) return { ok: false, tekst: r.tekst };
    const rij = items(r.data);
    alle.push(...rij);
    if (rij.length < 500) break;
  }
  const klanten = alle
    .map((c) => ({
      id: c.id,
      gearchiveerd: !!c.IsArchived,
      naam: c.Name || c.SearchName || '',
      zoeknaam: c.SearchName || '',
      nr: c.IdentifierNumber ?? '',
      kvk: c.ChamberOfCommerceNumber || '',
      plaats: c.City || '',
      postcode: c.PostalCode || postcodeUitAdres(c.FullAddress),
      adres: String(c.FullAddress || '').split('\n')[0] || '',
      email: c.EMail || '',
    }))
    .sort((x, y) => x.naam.localeCompare(y.naam, 'nl'));
  zetCache({ [CACHE_SLEUTEL[soort]]: klanten });
  return { ok: true, klanten };
}

/** Beste Reeleezee-klant bij een klant van de app: KvK, dan naam (+ plaats/postcode). */
export function rlzKlantVoorstel(klant, rlzKlanten = rlzCache().klanten || []) {
  const kvk = kvkSleutel(klant.kvk_nummer);
  if (kvk) {
    const k = rlzKlanten.filter((c) => kvkSleutel(c.kvk) === kvk);
    if (k.length === 1) return { id: k[0].id, op: 'KvK' };
  }
  const naam = rlzNaamSleutel(klant.naam);
  if (!naam) return null;
  const gelijk = rlzKlanten.filter((c) => rlzNaamSleutel(c.naam) === naam);
  if (gelijk.length === 1) return { id: gelijk[0].id, op: 'naam' };
  if (gelijk.length > 1) {
    const pc = pcSleutel(klant.postcode);
    const pl = String(klant.plaats || '').toLowerCase();
    const beter = gelijk.filter((c) => (pc && pcSleutel(c.postcode) === pc) || (pl && c.plaats.toLowerCase() === pl));
    if (beter.length === 1) return { id: beter[0].id, op: 'naam + plaats' };
  }
  return null;
}

/** Nieuwe klant in Reeleezee met de gegevens uit de app. Geeft { id } of { fout }. */
export async function rlzKlantAanmaken(klant, { straat = '', nummer = '' } = {}, soort = 'klant') {
  const a = encodeURIComponent(rlzAdmin());
  const naam = String(klant.naam || '').trim();
  if (!naam) return { fout: 'De klant heeft geen naam.' };
  const id = randomUUID();
  const body = { id, Name: naam.slice(0, 200), SearchName: naam.slice(0, 200) };
  if (straat) body.Street = straat.slice(0, 100);
  if (nummer) body.StreetNumber = nummer.slice(0, 20);
  if (klant.postcode) body.PostalCode = String(klant.postcode).slice(0, 20);
  if (klant.plaats) body.City = String(klant.plaats).slice(0, 100);
  const mail = String(klant.factuur_email || klant.email || '').split(/[;,\s]+/).find((x) => x.includes('@'));
  if (mail) body.EMail = mail.slice(0, 200);
  if (klant.kvk_nummer) body.ChamberOfCommerceNumber = String(klant.kvk_nummer).replace(/\s/g, '').slice(0, 20);
  const r = await rlzVraag('PUT', `/${a}/${RLZ_PAD[soort]}/${id}`, body);
  if (!r.ok) return { fout: r.tekst };
  const lijst = rlzCache()[CACHE_SLEUTEL[soort]] || [];
  lijst.push({ id, naam, zoeknaam: naam, nr: '', kvk: body.ChamberOfCommerceNumber || '', plaats: body.City || '', postcode: body.PostalCode || '', adres: [straat, nummer].filter(Boolean).join(' '), email: body.EMail || '' });
  zetCache({ [CACHE_SLEUTEL[soort]]: lijst.sort((x, y) => x.naam.localeCompare(y.naam, 'nl')) });
  return { id };
}

/** Een actie op een verkoopfactuur uitvoeren (bijv. 17 = definitief maken). */
export async function rlzFactuurActie(id, type) {
  const a = encodeURIComponent(rlzAdmin());
  return rlzVraag('POST', `/${a}/SalesInvoices/${encodeURIComponent(id)}/Actions`, { Type: type });
}

// Verkoopfactuur als concept in Reeleezee zetten (PUT op een vaste GUID, dus
// opnieuw versturen werkt de concept-factuur bij in plaats van te verdubbelen).
const CONTROLE_WACHT_MS = Number(process.env.REELEEZEE_CONTROLE_WACHT_MS || 4000);
export async function rlzFactuur({ id, klantId, datum, vervaldatum, nummer, referentie, omschrijving, regels }) {
  const a = encodeURIComponent(rlzAdmin());
  const iso = (d) => (d ? `${String(d).slice(0, 10)}T00:00:00` : undefined);
  const body = {
    id,
    Entity: { id: klantId },
    Date: iso(datum),
    DueDate: iso(vervaldatum),
    Reference: String(nummer || '').slice(0, 100),
    Description: String(omschrijving || `Factuur ${nummer}${referentie ? ` – uw ref. ${referentie}` : ''}`).slice(0, 250),
    DocumentLineList: regels.map((r, i) => ({
      id: r.id || randomUUID(),
      Sequence: i + 1,
      Description: String(r.omschrijving || '').slice(0, 500),
      Quantity: r.aantal,
      Price: r.prijs,
      TaxRate: { id: r.tariefId },
      ...(r.rekeningId ? { Account: { id: r.rekeningId } } : {}),
    })),
  };
  const put = await rlzVraag('PUT', `/${a}/SalesInvoices/${id}`, body);
  const verslag = { verstuurd: body, antwoordStatus: put.status, antwoord: put.data };
  if (!put.ok) return { ...put, verslag };
  // Controle: staat de factuur nu echt in Reeleezee?
  // Reeleezee verwerkt soms met vertraging: bij 404 nog twee keer kijken (alleen lezen).
  let terug = await rlzVraag('GET', `/${a}/SalesInvoices/${id}`);
  for (let i = 0; i < 2 && terug.status === 404; i++) {
    await new Promise((r) => setTimeout(r, CONTROLE_WACHT_MS));
    terug = await rlzVraag('GET', `/${a}/SalesInvoices/${id}`);
  }
  verslag.controleStatus = terug.status;
  verslag.controle = terug.data;
  if (terug.status === 404)
    return { ok: false, status: 404, nogNietZichtbaar: true, verslag, tekst: `Reeleezee antwoordde ${put.status} op het aanmaken, maar de factuur is daarna niet te vinden in Reeleezee. Zie Facturatie → Reeleezee → "Laatste verzending" voor details.` };
  return { ...put, verslag };
}

/** Velden van een bestaande klant in Reeleezee bijwerken (alleen de meegegeven velden). */
export async function rlzKlantBijwerken(id, velden, soort = 'klant') {
  const a = encodeURIComponent(rlzAdmin());
  return rlzVraag('PUT', `/${a}/${RLZ_PAD[soort]}/${encodeURIComponent(id)}`, { id, ...velden });
}

/** Bestand (bijv. PDF) ophalen; geeft { ok, buf, type } of { ok: false }. */
export function rlzBestand(pad, accept = 'application/pdf') {
  return rlzVraag('GET', pad, undefined, rlzInlog(), { binair: true, accept });
}

// ---- Grootboek (V100) ----
// Het pad van het rekeningschema verschilt per versie; het werkende pad wordt onthouden.
const GB_PADEN = ['Accounts', 'LedgerAccounts', 'GeneralLedgerAccounts', 'AccountPlan', 'ChartOfAccounts', 'Ledgers'];
function gbSoort(x, nummer) {
  const tekst = JSON.stringify([x.AccountType, x.Type, x.Category, x.ReportType, x.BalanceType]).toLowerCase();
  if (x.IsBalanceSheet === true || /balans|balance/.test(tekst)) return 'balans';
  if (/omzet|revenue|turnover|sales/.test(tekst)) return 'omzet';
  const eerste = String(nummer || '').trim()[0];
  if (eerste === '8') return 'omzet';
  if (['0', '1', '2', '3'].includes(eerste)) return 'balans';
  return 'kosten';
}
/** Rekeningschema uit Reeleezee. { ok, rekeningen: [{id, nummer, naam, soort, gearchiveerd}], pad } of { ok:false, tekst, proef } */
export async function rlzGrootboekOphalen() {
  const a = encodeURIComponent(rlzAdmin());
  const bekend = appInstelling('rlz_gb_pad');
  const paden = bekend ? [bekend, ...GB_PADEN.filter((p) => p !== bekend)] : GB_PADEN;
  const proef = [];
  for (const pad of paden) {
    const alle = [];
    let fout = null;
    for (let skip = 0; skip < 10000; skip += 500) {
      const r = await rlzVraag('GET', `/${a}/${pad}?$top=500&$skip=${skip}`);
      if (!r.ok) {
        fout = r;
        break;
      }
      const rij = items(r.data);
      alle.push(...rij);
      if (rij.length < 500) break;
    }
    proef.push(`${pad}: ${fout ? fout.status : `${alle.length} rekeningen`}`);
    if (fout) {
      if (fout.status === 401 || fout.status === 0) return { ok: false, tekst: fout.tekst, proef };
      continue;
    }
    const rekeningen = alle
      .filter((x) => !x.IsTotalAccount)
      .map((x) => {
        const nummer = String(x.AccountNumber ?? x.Number ?? x.Code ?? x.ReferenceNumber ?? '').trim();
        return { id: x.id, nummer, naam: String(x.Description || x.Name || '').trim(), soort: gbSoort(x, nummer), gearchiveerd: !!x.IsArchived };
      })
      .filter((x) => x.id && x.nummer)
      .sort((p, q) => p.nummer.localeCompare(q.nummer, 'nl', { numeric: true }));
    if (!rekeningen.length) continue;
    zetAppInstelling('rlz_gb_pad', pad);
    zetAppInstelling('rlz_gb_proef', proef.join(' · '));
    zetCache({ rekeningen: rekeningen.filter((x) => !x.gearchiveerd) });
    return { ok: true, rekeningen, pad, proef };
  }
  zetAppInstelling('rlz_gb_proef', proef.join(' · '));
  return { ok: false, tekst: `Reeleezee gaf geen rekeningschema terug (${proef.join(' · ')}). Controleer of de API-gebruiker recht heeft op Financieel → Menu Grootboek.`, proef };
}

// ---- PDF als bijlage bij een verkoopfactuur (V123) ----
// Bijlagen staan in Reeleezee onder {admin}/SalesInvoices/{id}/Uploads (lezen bevestigd);
// downloaden via {admin}/Files/{bijlage}/Download. Hoe je er een toevoegt staat niet in de
// documentatie: de manieren hieronder worden één voor één (per klik, nooit automatisch
// opnieuw) geprobeerd; de manier die werkt wordt onthouden.
// Volgorde = volgorde van proberen. A gaf bij Reeleezee 415 (verkeerd type): Uploads verwacht
// waarschijnlijk JSON, dus eerst het bestand los opslaan (Files) en daarna koppelen.
export const RLZ_UPLOAD_MANIEREN = {
  A: 'PUT SalesInvoices/{id}/Uploads/{nieuw} als multipart (bestand)',
  C: 'PUT Files/{nieuw} (ruwe PDF) en daarna koppelen via SalesInvoices/{id}/Uploads/{nieuw} (JSON)',
  E: 'PUT SalesInvoices/{id}/Uploads/{nieuw} als JSON met het bestand in base64',
  B: 'PUT SalesInvoices/{id}/Uploads/{nieuw} met het bestand als ruwe PDF',
};
function multipart(veld, bestandsnaam, buf, type = 'application/pdf') {
  const grens = `----TM${randomUUID().replace(/-/g, '')}`;
  const kop = Buffer.from(`--${grens}\r\nContent-Disposition: form-data; name="${veld}"; filename="${bestandsnaam}"\r\nContent-Type: ${type}\r\n\r\n`);
  const staart = Buffer.from(`\r\n--${grens}--\r\n`);
  return { ruw: Buffer.concat([kop, buf, staart]), contentType: `multipart/form-data; boundary=${grens}` };
}
export async function rlzBijlagen(factuurId) {
  const a = encodeURIComponent(rlzAdmin());
  const r = await rlzVraag('GET', `/${a}/SalesInvoices/${encodeURIComponent(factuurId)}/Uploads`);
  return r.ok ? items(r.data) : null;
}
/** Eén poging met één manier. Geeft { ok, tekst, verslag }. Controleert daarna (lezen) of de bijlage er staat. */
export async function rlzPdfUploaden(factuurId, bestandsnaam, buf, manier) {
  const a = encodeURIComponent(rlzAdmin());
  const fid = encodeURIComponent(factuurId);
  const nieuw = randomUUID();
  const verslag = { manier, beschrijving: RLZ_UPLOAD_MANIEREN[manier] || manier, stappen: [] };
  let r;
  if (manier === 'A') {
    r = await rlzVraag('PUT', `/${a}/SalesInvoices/${fid}/Uploads/${nieuw}`, undefined, rlzInlog(), multipart('file', bestandsnaam, buf));
  } else if (manier === 'B') {
    r = await rlzVraag('PUT', `/${a}/SalesInvoices/${fid}/Uploads/${nieuw}`, undefined, rlzInlog(), {
      ruw: buf,
      contentType: 'application/pdf',
      headers: { 'Content-Disposition': `attachment; filename="${bestandsnaam}"` },
    });
  } else if (manier === 'E') {
    r = await rlzVraag('PUT', `/${a}/SalesInvoices/${fid}/Uploads/${nieuw}`, { id: nieuw, FileName: bestandsnaam, Content: buf.toString('base64'), Data: buf.toString('base64') });
  } else if (manier === 'C' || manier === 'D') {
    r = await rlzVraag('PUT', `/${a}/Files/${nieuw}`, undefined, rlzInlog(), {
      ruw: buf,
      contentType: manier === 'C' ? 'application/pdf' : 'application/octet-stream',
      headers: { 'Content-Disposition': `attachment; filename="${bestandsnaam}"` },
    });
    verslag.stappen.push({ stap: 'Files', status: r.status, antwoord: r.data ?? r.tekst });
    // Gaf Files een eigen id/token terug, dan dat gebruiken bij het koppelen.
    const terug = r.ok && r.data && typeof r.data === 'object' ? r.data : null;
    if (r.ok) r = await rlzVraag('PUT', `/${a}/SalesInvoices/${fid}/Uploads/${nieuw}`, { id: nieuw, FileName: bestandsnaam, ...(terug && terug.Token ? { Token: terug.Token } : {}) });
  } else return { ok: false, tekst: 'Onbekende manier.', verslag };
  verslag.stappen.push({ stap: 'Uploads', status: r.status, antwoord: r.data ?? r.tekst });
  if (!r.ok) return { ok: false, tekst: r.tekst, verslag };
  // Controle: staat er nu een bijlage met deze naam?
  const lijst = await rlzBijlagen(factuurId);
  verslag.controle = lijst;
  const bijlage = (lijst || []).find((u) => u.id === nieuw) || (lijst || []).find((u) => String(u.FileName || '') === bestandsnaam);
  if (!bijlage) return { ok: false, tekst: `Reeleezee antwoordde ${r.status}, maar de bijlage staat er niet bij.`, verslag, nietGezien: true };
  // Staat er ook echt de PDF in (en niet alleen een lege bijlage met de naam)?
  const d = await rlzBestand(`/${a}/Files/${encodeURIComponent(bijlage.id)}/Download`, '*/*');
  verslag.download = { status: d.status, type: d.type, bytes: d.buf ? d.buf.length : 0, verstuurd: buf.length };
  const echtePdf = d.ok && d.buf && d.buf.subarray(0, 5).toString('latin1') === '%PDF-' && d.buf.length > buf.length * 0.5;
  if (!echtePdf) return { ok: false, tekst: 'De bijlage is aangemaakt, maar zonder (de juiste) inhoud. Controleer de factuur in Reeleezee en verwijder daar zo nodig de lege bijlage.', verslag, leeg: true };
  return { ok: true, verslag };
}
