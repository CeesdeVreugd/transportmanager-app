import { tekst, taalCode, euroT, bedragT, datumT, eenheidT, langeDatumT, landT } from './talen.js';
// Factuurdocumenten: PDF in de huisstijl en UBL (SI-UBL 2.0 / NLCIUS).
//
// De PDF wordt zonder extra pakketten opgebouwd (zelfde filosofie als
// src/pdf.js), maar met WinAnsi-codering zodat €, ë, é e.d. goed uitkomen, met
// het logo als afbeelding, rechts uitgelijnde bedragen en meerdere pagina's.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PAD = path.join(__dirname, '..', 'public', 'img', 'logo.png');

const A4_B = 595.28;
const A4_H = 841.89;
const BLAUW = [10 / 255, 10 / 255, 150 / 255]; // #0A0A96
const GRIJS = [90 / 255, 95 / 255, 128 / 255]; // #5A5F80
const LIJN = [225 / 255, 229 / 255, 240 / 255]; // #E1E5F0
const ZWART = [20 / 255, 22 / 255, 58 / 255]; // #14163A

// ---- Lettertypen: breedtes (1/1000 em) van Helvetica en Helvetica-Bold ----
const W_REG = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const W_VET = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
const SPECIAAL = { 'Š': [0x8a, 667], 'š': [0x9a, 500], 'Ž': [0x8e, 611], 'ž': [0x9e, 500], 'Œ': [0x8c, 1000], 'œ': [0x9c, 944], 'Ÿ': [0x9f, 667], '‰': [0x89, 1000], '‹': [0x8b, 333], '›': [0x9b, 333], '†': [0x86, 556], '‡': [0x87, 556], 'ƒ': [0x83, 556], '→': [0x96, 556], '€': [0x80, 556], '‚': [0x82, 222], '„': [0x84, 333], '…': [0x85, 1000], '‘': [0x91, 222], '’': [0x92, 222], '“': [0x93, 333], '”': [0x94, 333], '•': [0x95, 350], '–': [0x96, 556], '—': [0x97, 1000], '™': [0x99, 1000] };

function tekenInfo(ch, vet) {
  if (SPECIAAL[ch]) return SPECIAAL[ch];
  const code = ch.codePointAt(0);
  const tabel = vet ? W_VET : W_REG;
  if (code >= 32 && code <= 126) return [code, tabel[code - 32]];
  if (code >= 0xa0 && code <= 0xff) {
    const basis = ch.normalize('NFD')[0];
    const bc = basis.codePointAt(0);
    const breedte = bc >= 32 && bc <= 126 && basis !== ch ? tabel[bc - 32] : 556;
    return [code, breedte];
  }
  return [63, tabel[63 - 32]]; // '?'
}

export function tekstBreedte(tekst, grootte, vet = false) {
  let w = 0;
  for (const ch of String(tekst)) w += tekenInfo(ch, vet)[1];
  return (w * grootte) / 1000;
}

function pdfString(tekst, vet) {
  const bytes = [];
  for (const ch of String(tekst)) {
    const [code] = tekenInfo(ch, vet);
    if (code === 0x28 || code === 0x29 || code === 0x5c) bytes.push(0x5c);
    bytes.push(code);
  }
  return Buffer.from(bytes);
}

/** Breekt tekst af op woorden zodat elke regel binnen `max` punten past. */
export function afbreken(tekst, grootte, max, vet = false) {
  const regels = [];
  for (const alinea of String(tekst ?? '').split(/\r?\n/)) {
    let regel = '';
    for (const woord of alinea.split(/\s+/).filter(Boolean)) {
      const probeer = regel ? `${regel} ${woord}` : woord;
      if (tekstBreedte(probeer, grootte, vet) <= max) regel = probeer;
      else {
        if (regel) regels.push(regel);
        // Te lang woord hard afknippen.
        let rest = woord;
        while (tekstBreedte(rest, grootte, vet) > max && rest.length > 1) {
          let n = rest.length;
          while (n > 1 && tekstBreedte(rest.slice(0, n), grootte, vet) > max) n--;
          regels.push(rest.slice(0, n));
          rest = rest.slice(n);
        }
        regel = rest;
      }
    }
    regels.push(regel);
  }
  return regels.length ? regels : [''];
}

// ---- PNG inlezen (RGBA/RGB, 8 bit, niet-interlaced) en op wit samenvoegen ----
function leesPngAlsRgb(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('geen PNG');
  let pos = 8;
  let breedte = 0;
  let hoogte = 0;
  let kleurtype = 0;
  const idat = [];
  while (pos < buffer.length) {
    const len = buffer.readUInt32BE(pos);
    const type = buffer.toString('latin1', pos + 4, pos + 8);
    const data = buffer.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      breedte = data.readUInt32BE(0);
      hoogte = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('PNG niet ondersteund');
      kleurtype = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const kanalen = kleurtype === 6 ? 4 : kleurtype === 2 ? 3 : 0;
  if (!kanalen) throw new Error('PNG-kleurtype niet ondersteund');
  const ruw = zlib.inflateSync(Buffer.concat(idat));
  const rij = breedte * kanalen;
  const uit = Buffer.alloc(breedte * hoogte * 3);
  let vorige = Buffer.alloc(rij);
  for (let y = 0; y < hoogte; y++) {
    const filter = ruw[y * (rij + 1)];
    const lijn = Buffer.from(ruw.subarray(y * (rij + 1) + 1, (y + 1) * (rij + 1)));
    for (let i = 0; i < rij; i++) {
      const a = i >= kanalen ? lijn[i - kanalen] : 0;
      const b = vorige[i];
      const c = i >= kanalen ? vorige[i - kanalen] : 0;
      let v = lijn[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      lijn[i] = v & 0xff;
    }
    for (let x = 0; x < breedte; x++) {
      const s = x * kanalen;
      const alfa = kanalen === 4 ? lijn[s + 3] / 255 : 1;
      const d = (y * breedte + x) * 3;
      for (let k = 0; k < 3; k++) uit[d + k] = Math.round(lijn[s + k] * alfa + 255 * (1 - alfa));
    }
    vorige = lijn;
  }
  return { breedte, hoogte, rgb: uit };
}

let logoCache = null;
function logo() {
  if (logoCache === null) {
    try {
      logoCache = leesPngAlsRgb(fs.readFileSync(LOGO_PAD));
    } catch {
      logoCache = false;
    }
  }
  return logoCache || null;
}

// ---- Kleine PDF-schrijver ----
class Pdf {
  constructor() {
    this.paginas = [];
    this.nieuwePagina();
  }
  nieuwePagina() {
    this.p = [];
    this.paginas.push(this.p);
  }
  kleur(rgb) {
    return rgb.map((c) => c.toFixed(3)).join(' ');
  }
  tekst(x, y, tekst, { grootte = 9.5, vet = false, kleur = ZWART, rechts = false } = {}) {
    const xx = rechts ? x - tekstBreedte(tekst, grootte, vet) : x;
    this.p.push(Buffer.from(`BT ${this.kleur(kleur)} rg /${vet ? 'F2' : 'F1'} ${grootte} Tf 1 0 0 1 ${xx.toFixed(2)} ${y.toFixed(2)} Tm (`, 'latin1'));
    this.p.push(pdfString(tekst, vet));
    this.p.push(Buffer.from(') Tj ET\n', 'latin1'));
  }
  rect(x, y, w, h, kleur) {
    this.p.push(Buffer.from(`${this.kleur(kleur)} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f\n`, 'latin1'));
  }
  lijn(x1, y1, x2, y2, kleur = LIJN, dikte = 0.8) {
    this.p.push(Buffer.from(`${this.kleur(kleur)} RG ${dikte} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S\n`, 'latin1'));
  }
  afbeelding(x, y, w, h) {
    this.p.push(Buffer.from(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Im1 Do Q\n`, 'latin1'));
  }
  build({ titel = '' } = {}) {
    const lg = logo();
    const objecten = [];
    const voeg = (inhoud) => objecten.push(inhoud) && objecten.length;
    const catalog = voeg(null);
    const pages = voeg(null);
    const f1 = voeg(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', 'latin1'));
    const f2 = voeg(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>', 'latin1'));
    let img = null;
    if (lg) {
      const data = zlib.deflateSync(lg.rgb);
      img = voeg(
        Buffer.concat([
          Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${lg.breedte} /Height ${lg.hoogte} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`, 'latin1'),
          data,
          Buffer.from('\nendstream', 'latin1'),
        ])
      );
    }
    const kids = [];
    for (const pagina of this.paginas) {
      const inhoud = zlib.deflateSync(Buffer.concat(pagina));
      const c = voeg(
        Buffer.concat([Buffer.from(`<< /Length ${inhoud.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), inhoud, Buffer.from('\nendstream', 'latin1')])
      );
      const res = `/Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>${img ? ` /XObject << /Im1 ${img} 0 R >>` : ''} >>`;
      kids.push(voeg(Buffer.from(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 ${A4_B} ${A4_H}] ${res} /Contents ${c} 0 R >>`, 'latin1')));
    }
    objecten[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pages} 0 R >>`, 'latin1');
    objecten[pages - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`, 'latin1');
    const info = voeg(Buffer.concat([Buffer.from('<< /Producer (TransportManager) /Title (', 'latin1'), pdfString(titel, false), Buffer.from(') >>', 'latin1')]));

    const delen = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    let lengte = delen[0].length;
    const offsets = [];
    objecten.forEach((obj, i) => {
      offsets.push(lengte);
      const kop = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
      const staart = Buffer.from('\nendobj\n', 'latin1');
      delen.push(kop, obj, staart);
      lengte += kop.length + obj.length + staart.length;
    });
    let xref = `xref\n0 ${objecten.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) xref += `${String(o).padStart(10, '0')} 00000 n \n`;
    xref += `trailer\n<< /Size ${objecten.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${lengte}\n%%EOF`;
    delen.push(Buffer.from(xref, 'latin1'));
    return Buffer.concat(delen);
  }
}

// ---- Opmaak van bedragen en datums ----
export function euro(n) {
  const v = Number(n) || 0;
  return '€ ' + v.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function getal(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('nl-NL', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}
function datumNl(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}

// Afronden op centen, "half van nul af" (ook voor negatieve creditbedragen).
/**
 * Regeldatum in de omschrijving (V99): bij facturen die niet uit een rit of
 * zending komen, komt de datum van de regel vóór de omschrijving, tenzij die
 * datum er al in staat (zoals bij urenregels).
 */
export function metRegelDatum(regels, taal = 'nl') {
  if (!Array.isArray(regels) || regels.some((r) => r.bron_type === 'rit' || r.bron_type === 'zending')) return regels;
  return regels.map((r) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r.datum || ''));
    if (!m) return r;
    const [, j, mm, d] = m;
    const sep = taal === 'de' ? '.' : taal === 'en' ? '/' : '-';
    const datum = `${d}${sep}${mm}${sep}${j}`;
    const oms = String(r.omschrijving || '');
    const varianten = [`${d}-${mm}-${j}`, `${d}.${mm}.${j}`, `${d}/${mm}/${j}`, `${Number(d)}-${Number(mm)}-${j}`, `${Number(d)}-${Number(mm)}`, `${d}-${mm}`];
    if (varianten.some((v) => oms.includes(v))) return r;
    return { ...r, omschrijving: oms ? `${datum} – ${oms}` : datum };
  });
}

/**
 * Referentie per regel (V104): bij referentie_niveau 'regel' komt onder elke
 * regel met een eigen referentie "Uw referentie: …" (niet als die er al staat).
 */
export function metRegelReferentie(f, regels, taal = 'nl') {
  if (!f || f.referentie_niveau !== 'regel' || !Array.isArray(regels)) return regels;
  const label = tekst(taalCode(taal)).uwReferentie;
  return regels.map((r) => {
    const ref = String(r.referentie || '').trim();
    if (!ref || String(r.omschrijving || '').includes(ref)) return r;
    return { ...r, omschrijving: `${r.omschrijving || ''}\n${label}: ${ref}`.trim() };
  });
}

export function rond(n) {
  const v = Number(n) || 0;
  return (Math.sign(v) * Math.round(Math.abs(v) * 100 + 1e-9)) / 100;
}

export const BTW = {
  hoog: { pct: 21, label: '21%', ubl: 'S' },
  laag: { pct: 9, label: '9%', ubl: 'S' },
  verlegd: { pct: 0, label: 'verlegd', ubl: 'AE' },
  nul: { pct: 0, label: '0%', ubl: 'Z' },
  vrij: { pct: 0, label: 'vrijgesteld', ubl: 'E' },
};

/**
 * Totalen van een factuur: per btw-code de grondslag en de btw, afgerond per
 * tarief (zo rekent ook de Belastingdienst/het boekhoudpakket).
 */
export function berekenTotalen(regels) {
  const perCode = new Map();
  let excl = 0;
  for (const r of regels) {
    const bedrag = rond((Number(r.aantal) || 0) * (Number(r.prijs) || 0));
    excl += bedrag;
    const code = BTW[r.btw_code] ? r.btw_code : 'hoog';
    perCode.set(code, (perCode.get(code) || 0) + bedrag);
  }
  excl = rond(excl);
  const btwRegels = [...perCode.entries()].map(([code, grondslag]) => ({
    code,
    pct: BTW[code].pct,
    label: BTW[code].label,
    grondslag: rond(grondslag),
    btw: rond((rond(grondslag) * BTW[code].pct) / 100),
  }));
  const btw = rond(btwRegels.reduce((s, r) => s + r.btw, 0));
  return { excl, btw, incl: rond(excl + btw), btwRegels };
}

/**
 * Maakt de factuur-PDF in de huisstijl van De Vreugd (opbouw gelijk aan de
 * facturen van De Vreugd Productietechniek): logo links, bedrijfsgegevens
 * rechts, factuuradres en laad/losadres naast elkaar, de factuurgegevens met
 * de referentie van de klant groot en vet, de regels, totalen, betaaltekst en
 * een voettekst. Alle teksten in de taal van de factuur (nl/de/en/fr).
 *
 * f: { nummer, soort, taal, factuurdatum, vervaldatum, uw_referentie, onze_referentie, opmerking }
 * klant: { naam, tav, adres, postcode, plaats, land, btw_nummer, taal }
 * bedrijf: { naam, adres, postcode, plaats, telefoon, email, website, kvk, btw, iban, bic, slogan, voorwaarden }
 * rit (optioneel): { van, naar } — laad- en losadres bij een factuur van één rit.
 */
export function maakFactuurPdf({ f, klant, bedrijf, regels, concept = false, creditVanNummer = null, rit = null, voorbeeld = false }) {
  const pdf = new Pdf();
  const taal = taalCode(f.taal || (klant && klant.taal));
  regels = metRegelReferentie(f, metRegelDatum(regels, taal), taal);
  const t = tekst(taal);
  // Bedragen en korte datums in Nederlandse notatie (zoals de huisstijl), teksten vertaald.
  const euro = (n) => euroT(n, 'nl');
  const kort = (iso) => datumT(iso, 'nl');
  const L = 40;
  const R = A4_B - 40;
  const ZW = [0.1, 0.1, 0.12];
  const ACCENT = [21 / 255, 101 / 255, 230 / 255];
  const ROOD = [0.75, 0.2, 0.15];
  const totalen = berekenTotalen(regels);
  const isCredit = f.soort === 'credit';
  const titel = isCredit ? t.creditfactuur : t.factuur;

  // ---- Kop (elke pagina): logo links, bedrijfsgegevens rechts ----
  function kop() {
    const lg = logo();
    if (lg) {
      const w = 175;
      const h = (w * lg.hoogte) / lg.breedte;
      pdf.afbeelding(L, A4_H - 40 - h, w, h);
    } else {
      pdf.tekst(L, A4_H - 70, bedrijf.naam || '', { grootte: 18, vet: true, kleur: BLAUW });
    }
    const X = 400;
    let y = A4_H - 44;
    pdf.tekst(X, y, bedrijf.naam || '', { grootte: 10, vet: true, kleur: ZW });
    y -= 13;
    // Velden met een aanhef staan er altijd, ook als ze (nog) leeg zijn,
    // zodat de opbouw van de factuur altijd gelijk is (bijv. "Btw-nr.:").
    const regelsRechts = [
      ...String(bedrijf.adres || '').split(/\r?\n/),
      [bedrijf.postcode, bedrijf.plaats].filter(Boolean).join(' '),
      `E: ${bedrijf.email || ''}`,
      `T: ${bedrijf.telefoon || ''}`,
      `W: ${bedrijf.website || ''}`,
      `${t.kopKvk}: ${bedrijf.kvk || ''}`,
      `IBAN: ${bedrijf.iban || ''}`,
      `BIC: ${bedrijf.bic || ''}`,
      `${t.kopBtw}: ${bedrijf.btw || ''}`,
    ].filter((r) => String(r || '').trim());
    for (const r of regelsRechts) {
      pdf.tekst(X, y, r, { grootte: 8.5, kleur: ZW });
      y -= 11.5;
    }
    return y;
  }

  // ---- Voet (elke pagina) ----
  function voet(paginaNr, totaal) {
    pdf.tekst(L, 66, String(bedrijf.naam || '').toUpperCase(), { grootte: 12.5, vet: true, kleur: ACCENT });
    if (bedrijf.slogan) pdf.tekst(R, 66, String(bedrijf.slogan).toUpperCase(), { grootte: 12.5, vet: true, kleur: ACCENT, rechts: true });
    let y = 50;
    if (bedrijf.voorwaarden) {
      for (const r of afbreken(String(bedrijf.voorwaarden), 6.5, R - L).slice(0, 3)) {
        pdf.tekst(L, y, r, { grootte: 6.5, kleur: [0.45, 0.45, 0.5] });
        y -= 8.5;
      }
    }
    if (totaal > 1) pdf.tekst(R, 30, t.pagina(paginaNr, totaal), { grootte: 7.5, kleur: [0.45, 0.45, 0.5], rechts: true });
    if (concept) pdf.tekst(L, 30, t.conceptVoet, { grootte: 7.5, vet: true, kleur: ROOD });
  }

  // ---- Pagina 1 ----
  const onderKop = kop();
  let y = Math.min(onderKop - 22, A4_H - 190);

  // Adressen: factuuradres links, laad- en losadres rechts.
  const landRegel = (land) => (land && (land !== 'NL' || taal !== 'nl') ? landT(land, taal) : '');
  const factuurAdres = [
    klant.naam,
    // Altijd ter attentie van de crediteurenadministratie (vertaald).
    `${t.tav} ${t.crediteuren}`,
    ...String(klant.adres || '').split(/\r?\n/),
    [klant.postcode, klant.plaats].filter(Boolean).join('  '),
    landRegel(klant.land),
  ].filter((r) => String(r || '').trim());
  const RX = 300;
  pdf.tekst(L, y, t.factuuradres, { grootte: 10, vet: true, kleur: ZW });
  if (rit && (rit.van || rit.naar)) pdf.tekst(RX, y, t.ritadres, { grootte: 10, vet: true, kleur: ZW });
  let yl = y - 18;
  for (const r of factuurAdres) {
    for (const deel of afbreken(r, 10, RX - L - 16)) {
      pdf.tekst(L, yl, deel, { grootte: 10, kleur: ZW });
      yl -= 15;
    }
  }
  let yr = y - 18;
  if (rit && (rit.van || rit.naar)) {
    for (const [label, waarde] of [
      [t.laden, rit.van],
      [t.lossen, rit.naar],
    ]) {
      if (!waarde) continue;
      pdf.tekst(RX, yr, `${label}:`, { grootte: 10, kleur: GRIJS });
      const lx = RX + tekstBreedte(`${label}: `, 10) + 4;
      for (const deel of afbreken(String(waarde), 10, R - lx)) {
        pdf.tekst(lx, yr, deel, { grootte: 10, kleur: ZW });
        yr -= 15;
      }
    }
  }
  y = Math.min(yl, yr) - 16;

  // Titel en factuurgegevens.
  pdf.tekst(L, y, titel, { grootte: 15, vet: true, kleur: ZW });
  if (concept) pdf.tekst(L + tekstBreedte(titel, 15, true) + 10, y, t.concept, { grootte: 10, vet: true, kleur: ROOD });
  y -= 22;
  const meta = [
    [isCredit ? t.creditnummer : t.factuurnummer, f.nummer || t.concept.toLowerCase()],
    [t.factuurdatum, langeDatumT(f.factuurdatum, taal) || '—'],
    ...(!isCredit && f.vervaldatum ? [[t.vervaldatum, langeDatumT(f.vervaldatum, taal)]] : []),
    ...(creditVanNummer ? [[t.betreftFactuur, creditVanNummer]] : []),
    ...(f.onze_referentie ? [[t.onzeReferentie, f.onze_referentie]] : []),
    ...(klant.btw_nummer ? [[t.uwBtwNummer, klant.btw_nummer]] : []),
  ];
  const labelB = Math.max(...meta.map(([k]) => tekstBreedte(k, 10))) + 8;
  // Referentie van de klant rechts naast de factuurgegevens, vetgedrukt.
  if (f.referentie_niveau !== 'regel') {
    // Uw referentie: aanhef altijd, waarde vet als die er is (bij "per regel" niet op de voorkant).
    const RXR = 330;
    const label = `${t.uwReferentie}: `;
    pdf.tekst(RXR, y, label, { grootte: 10, vet: true, kleur: ZW });
    const vx = RXR + tekstBreedte(label, 10, true);
    if (f.uw_referentie) afbreken(String(f.uw_referentie), 10, R - vx, true).forEach((d, i) => pdf.tekst(vx, y - i * 14, d, { grootte: 10, vet: true, kleur: ZW }));
  }
  for (const [k, v, stijl] of meta) {
    const groot = stijl === 'groot';
    pdf.tekst(L, y, k, { grootte: 10, kleur: ZW, vet: groot });
    pdf.tekst(L + labelB, y, ':', { grootte: 10, kleur: ZW, vet: groot });
    const delen = afbreken(String(v), groot ? 13 : 10, R - (L + labelB + 10), groot);
    delen.forEach((d, i) => pdf.tekst(L + labelB + 10, y - i * (groot ? 16 : 14), d, { grootte: groot ? 13 : 10, vet: groot, kleur: groot ? BLAUW : ZW }));
    y -= (groot ? 19 : 16) + (delen.length - 1) * (groot ? 16 : 14);
  }
  y -= 8;
  pdf.tekst(L, y, t.hierbij, { grootte: 10, kleur: ZW });
  y -= 22;

  // ---- Regels ----
  const K = { pos: L + 3, aantal: L + 30, eenheid: L + 66, oms: L + 112, prijs: 478, sub: R - 3 };
  const omsMax = K.prijs - 62 - K.oms;
  function tabelKop(yy) {
    pdf.rect(L, yy - 5, R - L, 17, [0.9, 0.9, 0.9]);
    const o = { grootte: 9.5, kleur: ZW };
    pdf.tekst(K.pos, yy, t.pos, o);
    pdf.tekst(K.aantal, yy, t.aantal, o);
    pdf.tekst(K.eenheid, yy, t.eenheid, o);
    pdf.tekst(K.oms, yy, t.omschrijving, o);
    pdf.tekst(K.prijs, yy, t.prijsEenheid, { ...o, rechts: true });
    pdf.tekst(K.sub, yy, t.subtotaalKolom, { ...o, rechts: true });
    return yy - 20;
  }
  const opgemaakt = regels.map((r, i) => {
    const omsRegels = afbreken(r.omschrijving || '', 9.5, omsMax);
    const bedrag = rond((Number(r.aantal) || 0) * (Number(r.prijs) || 0));
    return { r, nr: i + 1, omsRegels, bedrag, hoogte: Math.max(1, omsRegels.length) * 12.5 + 6 };
  });
  const ONDERGRENS = 105;
  let paginaNr = 1;
  y = tabelKop(y);
  for (const o of opgemaakt) {
    if (y - o.hoogte < ONDERGRENS) {
      pdf.nieuwePagina();
      paginaNr++;
      y = tabelKop(kop() - 30);
    }
    const r = o.r;
    pdf.tekst(K.pos, y, String(o.nr), { grootte: 9.5, kleur: ZW });
    const aantal = Number(r.aantal) || 0;
    pdf.tekst(K.aantal, y, Number.isInteger(aantal) ? String(aantal) : bedragT(aantal, 'nl'), { grootte: 9.5, kleur: ZW });
    const eh = afbreken(eenheidT(r.eenheid, taal), 9.5, K.oms - K.eenheid - 4)[0] || '';
    pdf.tekst(K.eenheid, y, eh, { grootte: 9.5, kleur: ZW });
    o.omsRegels.forEach((d, j) => pdf.tekst(K.oms, y - j * 12.5, d, { grootte: 9.5, kleur: ZW }));
    pdf.tekst(K.prijs, y, euro(r.prijs), { grootte: 9.5, kleur: ZW, rechts: true });
    pdf.tekst(K.sub, y, euro(o.bedrag), { grootte: 9.5, kleur: ZW, rechts: true });
    y -= o.hoogte;
  }

  // ---- Totalen ----
  const totaalHoogte = 70 + totalen.btwRegels.length * 18;
  if (y - totaalHoogte < ONDERGRENS) {
    pdf.nieuwePagina();
    paginaNr++;
    y = kop() - 40;
  }
  const AX = R - 72; // begin van de bedragkolom
  y -= 4;
  pdf.lijn(AX, y + 10, R, y + 10, ZW, 0.7);
  y -= 6;
  pdf.tekst(R - 3, y, euro(totalen.excl), { grootte: 9.5, kleur: ZW, rechts: true });
  y -= 18;
  const eu = klant.land && klant.land !== 'NL';
  for (const b of totalen.btwRegels) {
    const label =
      b.code === 'verlegd'
        ? (eu ? t.verlegdRegelEU : t.verlegdRegel)(klant.btw_nummer || '')
        : b.code === 'nul'
          ? t.btwNul
          : b.code === 'vrij'
            ? t.btwVrij
            : t.btwOver(b.label, euro(b.grondslag));
    const delen = afbreken(label, 9.5, AX - 12 - (L + 40));
    delen.forEach((d, i) => pdf.tekst(AX - 12, y - i * 12, d, { grootte: 9.5, kleur: ZW, rechts: true }));
    pdf.tekst(R - 3, y, euro(b.btw), { grootte: 9.5, kleur: ZW, rechts: true });
    y -= 18 + (delen.length - 1) * 12;
  }
  pdf.lijn(AX, y + 10, R, y + 10, ZW, 0.7);
  y -= 6;
  pdf.tekst(AX - 12, y, t.totaal, { grootte: 10.5, vet: true, kleur: ZW, rechts: true });
  pdf.tekst(R - 3, y, euro(totalen.incl), { grootte: 10.5, vet: true, kleur: ZW, rechts: true });
  y -= 34;

  // ---- Opmerkingen (V115): duidelijk in een eigen blok met de kop "Opmerkingen" ----
  const opmRegels = String(f.opmerking || '')
    .split(/\r?\n/)
    .filter((r) => r.trim())
    .flatMap((r) => afbreken(r, 10, R - L - 16));
  if (opmRegels.length) {
    const kopH = 17;
    let i = 0;
    let eersteBlok = true;
    while (i < opmRegels.length) {
      // Past de kop + minstens één regel niet meer? Dan naar de volgende pagina.
      if (y - kopH - 14 < ONDERGRENS) {
        pdf.nieuwePagina();
        paginaNr++;
        y = kop() - 40;
      }
      const ruimte = Math.max(1, Math.floor((y - kopH - 8 - ONDERGRENS) / 13.5));
      const deel = opmRegels.slice(i, i + ruimte);
      const blokH = kopH + 8 + deel.length * 13.5 + 4;
      pdf.rect(L, y - blokH + 12, R - L, blokH, [0.97, 0.97, 0.97]);
      pdf.rect(L, y - 5, R - L, kopH, [0.9, 0.9, 0.9]);
      pdf.tekst(L + 8, y, `${t.opmerkingenKop || 'Opmerkingen'}${eersteBlok ? '' : ' (vervolg)'}`, { grootte: 10.5, vet: true, kleur: ZW });
      let yy = y - kopH - 6;
      for (const regel of deel) {
        pdf.tekst(L + 8, yy, regel, { grootte: 10, kleur: ZW });
        yy -= 13.5;
      }
      y = yy - 14;
      i += deel.length;
      eersteBlok = false;
    }
  }

  // ---- Betaaltekst ----
  const noten = [];
  if (!isCredit) noten.push(t.betaling(kort(f.vervaldatum) || t.deVervaldatum, bedrijf.iban || '…'));
  if (isCredit) noten.push(t.creditNota);
  if (totalen.btwRegels.some((b) => b.code === 'nul')) noten.push(t.notaNul);
  for (const n of noten) {
    const delen = afbreken(n, 10, R - L);
    // Een korte tekst niet over twee pagina's verdelen.
    if (delen.length <= 4 && y - (delen.length - 1) * 13.5 < ONDERGRENS - 10) {
      pdf.nieuwePagina();
      paginaNr++;
      y = kop() - 40;
    }
    for (const regel of delen) {
      if (y < ONDERGRENS - 10) {
        pdf.nieuwePagina();
        paginaNr++;
        y = kop() - 40;
      }
      pdf.tekst(L, y, regel, { grootte: 10, kleur: ZW });
      y -= 13.5;
    }
    y -= 6;
  }

  // Voeten pas op het eind (nu het aantal pagina's bekend is).
  const totaalPaginas = pdf.paginas.length;
  pdf.paginas.forEach((p, i) => {
    pdf.p = p;
    voet(i + 1, totaalPaginas);
  });
  return pdf.build({ titel: `${isCredit ? t.creditKlein : t.factuurKlein} ${f.nummer || t.concept.toLowerCase()}` });
}

// ---- UBL (SI-UBL 2.0 / NLCIUS) ----
function x(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}
const bedragXml = (n) => rond(n).toFixed(2);
const EENHEID_UBL = { uur: 'HUR', uren: 'HUR', km: 'KMT', rit: 'C62', pallet: 'C62', st: 'C62', stuks: 'C62' };

// Adres in één regel ("De Vlasman 6, 6669 ND Dodewaard") met lege postcode/plaats:
// postcode en plaats eruit halen (ook gebruikt door facturatie.js).
export function adresAangevuld(k) {
  if (!k || !k.adres || (k.postcode && k.plaats)) return k;
  const delen = String(k.adres).split(/\s*[,\n]\s*/).filter(Boolean);
  for (let i = delen.length - 1; i > 0; i--) {
    const m = /^(\d{4}\s?[A-Z]{2}|\d{4,5}|[A-Z]{1,2}\d[\dA-Z]?\s?\d[A-Z]{2})\s+(.+)$/i.exec(delen[i]);
    if (m) {
      return { ...k, adres: delen.slice(0, i).join(', '), postcode: k.postcode || m[1].toUpperCase().replace(/^(\d{4})([A-Z]{2})$/, '$1 $2'), plaats: k.plaats || m[2] };
    }
  }
  if (!k.plaats && delen.length > 1 && !/\d/.test(delen[delen.length - 1])) return { ...k, adres: delen.slice(0, -1).join(', '), plaats: delen[delen.length - 1] };
  return k;
}
// Landcode (ISO 3166, 2 letters). Ook "Nederland", "Duitsland" e.d. worden omgezet.
const LANDNAMEN = { nederland: 'NL', holland: 'NL', belgie: 'BE', 'belgië': 'BE', duitsland: 'DE', deutschland: 'DE', frankrijk: 'FR', luxemburg: 'LU', polen: 'PL', italie: 'IT', 'italië': 'IT', spanje: 'ES', oostenrijk: 'AT', zwitserland: 'CH', denemarken: 'DK', 'verenigd koninkrijk': 'GB', engeland: 'GB', tsjechie: 'CZ', 'tsjechië': 'CZ' };
export function landCode(land) {
  const l = String(land || '').trim();
  if (/^[A-Za-z]{2}$/.test(l)) return l.toUpperCase().replace('UK', 'GB');
  return LANDNAMEN[l.toLowerCase()] || 'NL';
}
function adresXml(a0) {
  const a = adresAangevuld(a0) || {};
  const straat = String(a.adres || '').split(/\r?\n/)[0] || '';
  return `<cac:PostalAddress>
      ${straat ? `<cbc:StreetName>${x(straat)}</cbc:StreetName>` : ''}
      ${a.plaats ? `<cbc:CityName>${x(a.plaats)}</cbc:CityName>` : ''}
      ${a.postcode ? `<cbc:PostalZone>${x(a.postcode)}</cbc:PostalZone>` : ''}
      <cac:Country><cbc:IdentificationCode>${landCode(a.land)}</cbc:IdentificationCode></cac:Country>
    </cac:PostalAddress>`;
}

/**
 * Maakt een UBL-factuur (of UBL-creditnota) met de PDF erin, zodat een
 * boekhoudpakket (Reeleezee, SnelStart) de factuur exact kan overnemen.
 */
export function maakFactuurUbl({ f, klant, bedrijf, regels, pdf, creditVanNummer = null }) {
  regels = metRegelReferentie(f, metRegelDatum(regels, taalCode(f.taal || (klant && klant.taal))), taalCode(f.taal || (klant && klant.taal)));
  const isCredit = f.soort === 'credit';
  const teken = isCredit ? -1 : 1; // creditnota: bedragen positief
  const t = berekenTotalen(regels);
  const Doc = isCredit ? 'CreditNote' : 'Invoice';
  const LineTag = isCredit ? 'CreditNoteLine' : 'InvoiceLine';
  const QtyTag = isCredit ? 'CreditedQuantity' : 'InvoicedQuantity';
  const ns = isCredit ? 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2' : 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2';
  const kvkBedrijf = String(bedrijf.kvk || '').replace(/\D/g, '');
  const kvkKlant = String(klant.kvk_nummer || '').replace(/\D/g, '');

  const regelsXml = regels
    .map((r, i) => {
      const code = BTW[r.btw_code] ? r.btw_code : 'hoog';
      const bedrag = rond((Number(r.aantal) || 0) * (Number(r.prijs) || 0));
      const aantal = (Number(r.aantal) || 0) * teken;
      const prijs = Number(r.prijs) || 0;
      // UBL kent geen negatieve prijs; een negatieve regel = negatief aantal.
      const q = prijs < 0 ? -aantal : aantal;
      const p = Math.abs(prijs);
      return `<cac:${LineTag}>
    <cbc:ID>${i + 1}</cbc:ID>
    <cbc:${QtyTag} unitCode="${EENHEID_UBL[String(r.eenheid || '').toLowerCase()] || 'C62'}">${Number(q.toFixed(4))}</cbc:${QtyTag}>
    <cbc:LineExtensionAmount currencyID="EUR">${bedragXml(bedrag * teken)}</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Name>${x(String(r.omschrijving || '').slice(0, 200))}</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>${BTW[code].ubl}</cbc:ID>
        <cbc:Percent>${BTW[code].pct}</cbc:Percent>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price><cbc:PriceAmount currencyID="EUR">${p.toFixed(2)}</cbc:PriceAmount></cac:Price>
  </cac:${LineTag}>`;
    })
    .join('\n  ');

  const btwXml = t.btwRegels
    .map(
      (b) => `<cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="EUR">${bedragXml(b.grondslag * teken)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="EUR">${bedragXml(b.btw * teken)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID>${BTW[b.code].ubl}</cbc:ID>
        <cbc:Percent>${b.pct}</cbc:Percent>
        ${b.code === 'verlegd' ? '<cbc:TaxExemptionReason>Btw verlegd</cbc:TaxExemptionReason>' : ''}
        ${b.code === 'vrij' ? '<cbc:TaxExemptionReason>Vrijgesteld van btw</cbc:TaxExemptionReason>' : ''}
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>`
    )
    .join('\n    ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<${Doc} xmlns="${ns}" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:fdc:nen.nl:nlcius:v1.0</cbc:CustomizationID>
  <cbc:ProfileID>urn:fdc:peppol.eu:2017:poacc:billing:01:1.0</cbc:ProfileID>
  <cbc:ID>${x(f.nummer)}</cbc:ID>
  <cbc:IssueDate>${x(f.factuurdatum)}</cbc:IssueDate>
  ${!isCredit && f.vervaldatum ? `<cbc:DueDate>${x(f.vervaldatum)}</cbc:DueDate>` : ''}
  <cbc:${isCredit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'}>${isCredit ? '381' : '380'}</cbc:${isCredit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'}>
  ${f.opmerking ? `<cbc:Note>${x(f.opmerking)}</cbc:Note>` : ''}
  <cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
  <cbc:BuyerReference>${x(f.uw_referentie || f.nummer)}</cbc:BuyerReference>
  ${creditVanNummer ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${x(creditVanNummer)}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>` : ''}
  ${
    pdf
      ? `<cac:AdditionalDocumentReference>
    <cbc:ID>${x(f.nummer)}</cbc:ID>
    <cac:Attachment>
      <cbc:EmbeddedDocumentBinaryObject mimeCode="application/pdf" filename="${x(f.nummer)}.pdf">${pdf.toString('base64')}</cbc:EmbeddedDocumentBinaryObject>
    </cac:Attachment>
  </cac:AdditionalDocumentReference>`
      : ''
  }
  <cac:AccountingSupplierParty>
    <cac:Party>
      ${kvkBedrijf ? `<cbc:EndpointID schemeID="0106">${kvkBedrijf}</cbc:EndpointID>` : ''}
      <cac:PartyName><cbc:Name>${x(bedrijf.naam)}</cbc:Name></cac:PartyName>
      ${adresXml(bedrijf)}
      ${bedrijf.btw ? `<cac:PartyTaxScheme><cbc:CompanyID>${x(String(bedrijf.btw).replace(/\s/g, ''))}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>` : ''}
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${x(bedrijf.naam)}</cbc:RegistrationName>
        ${kvkBedrijf ? `<cbc:CompanyID schemeID="0106">${kvkBedrijf}</cbc:CompanyID>` : ''}
      </cac:PartyLegalEntity>
      ${bedrijf.email || bedrijf.telefoon ? `<cac:Contact>${bedrijf.telefoon ? `<cbc:Telephone>${x(bedrijf.telefoon)}</cbc:Telephone>` : ''}${bedrijf.email ? `<cbc:ElectronicMail>${x(bedrijf.email)}</cbc:ElectronicMail>` : ''}</cac:Contact>` : ''}
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      ${kvkKlant ? `<cbc:EndpointID schemeID="0106">${kvkKlant}</cbc:EndpointID>` : ''}
      <cac:PartyName><cbc:Name>${x(klant.naam)}</cbc:Name></cac:PartyName>
      ${adresXml(klant)}
      ${klant.btw_nummer ? `<cac:PartyTaxScheme><cbc:CompanyID>${x(String(klant.btw_nummer).replace(/\s/g, ''))}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>` : ''}
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${x(klant.naam)}</cbc:RegistrationName>
        ${kvkKlant ? `<cbc:CompanyID schemeID="0106">${kvkKlant}</cbc:CompanyID>` : ''}
      </cac:PartyLegalEntity>
      ${klant.factuur_email || klant.email ? `<cac:Contact>${klant.tav ? `<cbc:Name>${x(klant.tav)}</cbc:Name>` : ''}<cbc:ElectronicMail>${x(klant.factuur_email || klant.email)}</cbc:ElectronicMail></cac:Contact>` : ''}
    </cac:Party>
  </cac:AccountingCustomerParty>
  ${
    !isCredit && bedrijf.iban
      ? `<cac:PaymentMeans>
    <cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>
    <cbc:PaymentID>${x(f.nummer)}</cbc:PaymentID>
    <cac:PayeeFinancialAccount>
      <cbc:ID>${x(String(bedrijf.iban).replace(/\s/g, ''))}</cbc:ID>
    </cac:PayeeFinancialAccount>
  </cac:PaymentMeans>
  <cac:PaymentTerms><cbc:Note>Betaling binnen ${Number(f.betaaltermijn) || 30} dagen</cbc:Note></cac:PaymentTerms>`
      : isCredit
        ? `<cac:PaymentTerms><cbc:Note>Wordt verrekend of terugbetaald${creditVanNummer ? ` (creditering van factuur ${x(creditVanNummer)})` : ''}</cbc:Note></cac:PaymentTerms>`
        : ''
  }
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="EUR">${bedragXml(t.btw * teken)}</cbc:TaxAmount>
    ${btwXml}
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="EUR">${bedragXml(t.excl * teken)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="EUR">${bedragXml(t.excl * teken)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="EUR">${bedragXml(t.incl * teken)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="EUR">${bedragXml(t.incl * teken)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  ${regelsXml}
</${Doc}>
`.replace(/\n\s*\n/g, '\n');
}

// ---------------------------------------------------------------- Reeleezee-XML (V60)
// Verkoopfactuur in precies de opbouw die Reeleezee zelf exporteert (UBL 2.0,
// Nederlandse variant "NL" 1.9), zodat het bestand in Reeleezee kan worden
// gesleept. Opbouw nagebouwd op een export uit Reeleezee (factuur 20260109);
// alleen de digitale handtekening van Reeleezee zelf zit er niet in.
const RLZ_BTW = {
  hoog: { id: 'H', naam: 'NL, Hoog Tarief' },
  laag: { id: 'L', naam: 'NL, Laag Tarief' },
  nul: { id: 'N', naam: 'NL, Nul Tarief' },
  verlegd: { id: 'V', naam: 'NL, Verlegd' },
  vrij: { id: 'E', naam: 'NL, Vrijgesteld' },
};
const LANDLIJST = 'listID="ISO3166-1" listAgencyID="6" listAgencyName="United Nations Economic Commission for Europe" listName="Country" listVersionID="0.3" listURI="http://docs.oasis-open.org/ubl/os-UBL-2.0-update/cl/gc/default/CountryIdentificationCode-2.0.gc" listSchemeURI="urn:oasis:names:specification:ubl:codelist:gc:CountryIdentificationCode"';
const rlzGetal = (n) => String(Number((Number(n) || 0).toFixed(2)));
// "Meester J. van Dolderenstraat 23" → straat + huisnummer.
export function straatEnNummer(adres) {
  const regel = String(adres || '').split(/\r?\n/)[0].split(',')[0].trim();
  const m = /^(.*?\D)\s*(\d+\s*[a-zA-Z]?(?:[-\s/]\s*\w+)?)$/.exec(regel);
  return m ? { straat: m[1].trim(), nummer: m[2].replace(/\s+/g, ' ').trim() } : { straat: regel, nummer: '' };
}
function rlzAdres(a0, tag) {
  const a = adresAangevuld(a0) || {};
  const { straat, nummer } = straatEnNummer(a.adres);
  return `<cac:${tag}>
				${straat ? `<cbc:StreetName>${x(straat)}</cbc:StreetName>` : ''}
				${nummer ? `<cbc:BuildingNumber>${x(nummer)}</cbc:BuildingNumber>` : ''}
				${a.plaats ? `<cbc:CityName>${x(a.plaats)}</cbc:CityName>` : ''}
				${a.postcode ? `<cbc:PostalZone>${x(a.postcode)}</cbc:PostalZone>` : ''}
				<cac:Country>
					<cbc:IdentificationCode ${LANDLIJST}>${landCode(a.land)}</cbc:IdentificationCode>
				</cac:Country>
			</cac:${tag}>`;
}
function rlzBtwCategorie(code, pct, metId) {
  const b = RLZ_BTW[code] || RLZ_BTW.hoog;
  return `<cac:TaxCategory>
					${metId ? `<cbc:ID>${b.id}</cbc:ID>` : ''}
					<cbc:Name>${x(b.naam)}</cbc:Name>
					<cbc:Percent>${rlzGetal(pct)}</cbc:Percent>
					<cac:TaxScheme>
						<cbc:Name>BTW</cbc:Name>
					</cac:TaxScheme>
				</cac:TaxCategory>`;
}

export function maakReeleezeeXml({ f, klant, bedrijf, regels }) {
  regels = metRegelReferentie(f, metRegelDatum(regels, taalCode(f.taal || (klant && klant.taal))), taalCode(f.taal || (klant && klant.taal)));
  const teken = f.soort === 'credit' ? -1 : 1;
  const t = berekenTotalen(regels);
  const kvk = String(bedrijf.kvk || '').replace(/\D/g, '');
  const datum = x(f.factuurdatum);
  const regelsXml = regels
    .map((r, i) => {
      const code = BTW[r.btw_code] ? r.btw_code : 'hoog';
      const pct = BTW[code].pct;
      const bedrag = rond((Number(r.aantal) || 0) * (Number(r.prijs) || 0)) * teken;
      const btw = rond((bedrag * pct) / 100);
      return `<cac:InvoiceLine>
		<cbc:ID>${i + 1}</cbc:ID>
		<cbc:InvoicedQuantity unitCode="EA">${String(Number(((Number(r.aantal) || 0) * teken).toFixed(4)))}</cbc:InvoicedQuantity>
		<cbc:LineExtensionAmount currencyID="EUR">${rlzGetal(bedrag)}</cbc:LineExtensionAmount>
		<cbc:FreeOfChargeIndicator>false</cbc:FreeOfChargeIndicator>
		<cac:TaxTotal>
			<cbc:TaxAmount currencyID="EUR">${rlzGetal(btw)}</cbc:TaxAmount>
			<cac:TaxSubtotal>
				<cbc:TaxableAmount currencyID="EUR">${rlzGetal(bedrag)}</cbc:TaxableAmount>
				<cbc:TaxAmount currencyID="EUR">${rlzGetal(btw)}</cbc:TaxAmount>
				${rlzBtwCategorie(code, pct, true)}
			</cac:TaxSubtotal>
		</cac:TaxTotal>
		<cac:Item>
			<cbc:CatalogueIndicator>false</cbc:CatalogueIndicator>
			<cbc:Name>${x(String(r.omschrijving || '').slice(0, 200))}</cbc:Name>
		</cac:Item>
		<cac:Price>
			<cbc:PriceAmount currencyID="EUR">${rlzGetal(Number(r.prijs) || 0)}</cbc:PriceAmount>
			<cbc:BaseQuantity unitCode="EA">1</cbc:BaseQuantity>
		</cac:Price>
	</cac:InvoiceLine>`;
    })
    .join('\n\t');
  const btwXml = t.btwRegels
    .map(
      (b) => `<cac:TaxSubtotal>
			<cbc:TaxableAmount currencyID="EUR">${rlzGetal(b.grondslag * teken)}</cbc:TaxableAmount>
			<cbc:TaxAmount currencyID="EUR">${rlzGetal(b.btw * teken)}</cbc:TaxAmount>
			${rlzBtwCategorie(b.code, b.pct, false)}
		</cac:TaxSubtotal>`
    )
    .join('\n\t\t');
  const contactKlant = klant.tav && !/crediteuren/i.test(klant.tav) ? klant.tav : '';
  return `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<doc:Invoice xmlns:doc="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2" xmlns:nl-cac="urn:digi-inkoop:ubl:2.0:NL:1.8:UBL-NL-CommonAggregateComponents-2" xmlns:nl-cbc="urn:digi-inkoop:ubl:2.0:NL:1.7:UBL-NL-CommonBasicComponents-2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
	<cbc:UBLVersionID>2.0</cbc:UBLVersionID>
	<cbc:CustomizationID>1.9</cbc:CustomizationID>
	<cbc:ProfileID>NL</cbc:ProfileID>
	<cbc:ID>${x(f.nummer)}</cbc:ID>
	<cbc:CopyIndicator>false</cbc:CopyIndicator>
	<cbc:IssueDate>${datum}</cbc:IssueDate>
	<cbc:InvoiceTypeCode listID="NL-1001" listAgencyID="88" listAgencyName="Logius Gegevensbeheer NL-Overheid" listName="FactuurSoort" listVersionID="1.7" listURI="http://www.nltaxonomie.nl/ubl/2.0/NL/1.7/cl/gc/InvoiceTypeCode.gc" listSchemeURI="urn:digi-inkoop:ubl:2.0:NL:1.7:gc:InvoiceTypeCode">D</cbc:InvoiceTypeCode>
	${f.opmerking || f.uw_referentie ? `<cbc:Note>${x([f.uw_referentie ? `Uw referentie: ${f.uw_referentie}` : '', f.opmerking || ''].filter(Boolean).join(' – '))}</cbc:Note>` : ''}
	<cbc:DocumentCurrencyCode listID="ISO 4217 Alpha" listAgencyID="6" listAgencyName="United Nations Economic Commission for Europe" listName="Currency" listVersionID="2001" listURI="http://docs.oasis-open.org/ubl/os-UBL-2.0-update/cl/gc/cefact/CurrencyCode-2.0.gc" listSchemeURI="urn:un:unece:uncefact:codelist:specification:54217">EUR</cbc:DocumentCurrencyCode>
	<cac:InvoicePeriod>
		<cbc:StartDate>${datum}</cbc:StartDate>
		<cbc:EndDate>${datum}</cbc:EndDate>
		<cbc:DescriptionCode listID="NL-1004" listAgencyID="88" listAgencyName="Logius Gegevensbeheer NL-Overheid" listName="FactuurPeriodDescriptionCode" listVersionID="1.7" listURI="http://www.nltaxonomie.nl/ubl/2.0/NL/1.7/cl/gc/InvoicePeriodDescriptionCode.gc" listSchemeURI="urn:digi-inkoop:ubl:2.0:NL:1.7:gc:InvoicePeriodDescriptionCode">I</cbc:DescriptionCode>
	</cac:InvoicePeriod>
	<cac:OrderReference>
		<cbc:ID>${x(f.uw_referentie || f.nummer)}</cbc:ID>
	</cac:OrderReference>
	<cac:AccountingSupplierParty>
		<cac:Party>
			${kvk ? `<cac:PartyIdentification>
				<cbc:ID schemeAgencyID="NL" schemeAgencyName="KvK">${kvk}</cbc:ID>
			</cac:PartyIdentification>` : ''}
			<cac:PartyName>
				<cbc:Name>${x(bedrijf.naam)}</cbc:Name>
			</cac:PartyName>
			<cac:PhysicalLocation>
			${rlzAdres(bedrijf, 'Address')}
			</cac:PhysicalLocation>
			${bedrijf.btw ? `<cac:PartyTaxScheme>
				<cbc:CompanyID>${x(String(bedrijf.btw).replace(/\s/g, ''))}</cbc:CompanyID>
				<cac:TaxScheme>
					<cbc:ID>VAT</cbc:ID>
				</cac:TaxScheme>
			</cac:PartyTaxScheme>` : ''}
			<cac:PartyLegalEntity>
			${rlzAdres(bedrijf, 'RegistrationAddress')}
			</cac:PartyLegalEntity>
			<cac:Contact>
				<cbc:Name>${x(bedrijf.naam)}</cbc:Name>
				${bedrijf.telefoon ? `<cbc:Telephone>${x(bedrijf.telefoon)}</cbc:Telephone>` : ''}
				${bedrijf.email ? `<cbc:ElectronicMail>${x(bedrijf.email)}</cbc:ElectronicMail>` : ''}
			</cac:Contact>
		</cac:Party>
	</cac:AccountingSupplierParty>
	<cac:AccountingCustomerParty>
		<cac:Party>
			<cac:PartyIdentification>
				<cbc:ID schemeAgencyID="NL" schemeAgencyName="BTW">${x(String(klant.btw_nummer || '').replace(/\s/g, ''))}</cbc:ID>
			</cac:PartyIdentification>
			<cac:PartyName>
				<cbc:Name>${x(klant.naam)}</cbc:Name>
			</cac:PartyName>
			${rlzAdres(klant, 'PostalAddress')}
			<cac:PartyLegalEntity />
			${contactKlant ? `<cac:Contact>
				<cbc:Name>${x(contactKlant)}</cbc:Name>
			</cac:Contact>` : ''}
		</cac:Party>
	</cac:AccountingCustomerParty>
	<cac:Delivery>
		<cbc:ActualDeliveryDate>${datum}</cbc:ActualDeliveryDate>
	</cac:Delivery>
	${bedrijf.iban ? `<cac:PaymentMeans>
		<cbc:PaymentMeansCode listID="UN/ECE 4461" listAgencyID="6" listAgencyName="United Nations Economic Commission for Europe" listName="Payment Means" listVersionID="D03A" listURI="http://docs.oasis-open.org/ubl/os-UBL-2.0-update/cl/gc/default/PaymentMeansCode-2.0.gc" listSchemeURI="urn:oasis:names:specification:ubl:codelist:gc:PaymentMeansCode">42</cbc:PaymentMeansCode>
		${f.vervaldatum ? `<cbc:PaymentDueDate>${x(f.vervaldatum)}</cbc:PaymentDueDate>` : ''}
		<cac:PayeeFinancialAccount>
			<cbc:ID>${x(String(bedrijf.iban).replace(/\s/g, ''))}</cbc:ID>
		</cac:PayeeFinancialAccount>
	</cac:PaymentMeans>` : ''}
	<cac:TaxTotal>
		<cbc:TaxAmount currencyID="EUR">${rlzGetal(t.btw * teken)}</cbc:TaxAmount>
		${btwXml}
	</cac:TaxTotal>
	<cac:LegalMonetaryTotal>
		<cbc:LineExtensionAmount currencyID="EUR">${rlzGetal(t.excl * teken)}</cbc:LineExtensionAmount>
		<cbc:TaxExclusiveAmount currencyID="EUR">${rlzGetal(t.excl * teken)}</cbc:TaxExclusiveAmount>
		<cbc:TaxInclusiveAmount currencyID="EUR">${rlzGetal(t.incl * teken)}</cbc:TaxInclusiveAmount>
		<cbc:PayableAmount currencyID="EUR">${rlzGetal(t.incl * teken)}</cbc:PayableAmount>
	</cac:LegalMonetaryTotal>
	${regelsXml}
</doc:Invoice>
`.replace(/\n\s*\n/g, '\n');
}
