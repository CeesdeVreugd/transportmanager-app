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
 * Maakt de factuur-PDF.
 * f: { nummer, soort, factuurdatum, vervaldatum, uw_referentie, onze_referentie, opmerking }
 * klant: { naam, tav, adres, postcode, plaats, land, btw_nummer, btw_regeling }
 * bedrijf: { naam, adres, postcode, plaats, telefoon, email, website, kvk, btw, iban, bic }
 */
export function maakFactuurPdf({ f, klant, bedrijf, regels, concept = false, creditVanNummer = null }) {
  const pdf = new Pdf();
  const L = 50;
  const R = A4_B - 50;
  const totalen = berekenTotalen(regels);
  const isCredit = f.soort === 'credit';

  // Kolommen van de regeltabel.
  const K = { datum: L, oms: L + 58, aantal: 372, prijs: 428, btw: 438, bedrag: R };
  const omsMax = 205;

  function kop(paginaNr) {
    const lg = logo();
    if (lg) {
      const w = 170;
      pdf.afbeelding(L, A4_H - 50 - (w * lg.hoogte) / lg.breedte, w, (w * lg.hoogte) / lg.breedte);
    } else {
      pdf.tekst(L, A4_H - 70, bedrijf.naam || '', { grootte: 18, vet: true, kleur: BLAUW });
    }
    let y = A4_H - 52;
    const rechtsRegels = [
      [bedrijf.naam, true],
      [bedrijf.adres],
      [[bedrijf.postcode, bedrijf.plaats].filter(Boolean).join(' ')],
      [bedrijf.telefoon ? `T ${bedrijf.telefoon}` : ''],
      [bedrijf.email],
      [bedrijf.website],
    ].filter(([t]) => t);
    for (const [t, vet] of rechtsRegels) {
      pdf.tekst(R, y, t, { grootte: 8.5, vet: !!vet, kleur: vet ? BLAUW : GRIJS, rechts: true });
      y -= 11.5;
    }
    if (paginaNr > 1) {
      pdf.tekst(L, A4_H - 120, `${isCredit ? 'Creditfactuur' : 'Factuur'} ${f.nummer || 'concept'} (vervolg)`, { grootte: 11, vet: true, kleur: BLAUW });
    }
  }

  function voet(paginaNr, totaal) {
    pdf.lijn(L, 62, R, 62);
    const delen = [
      bedrijf.kvk ? `KvK ${bedrijf.kvk}` : '',
      bedrijf.btw ? `Btw ${bedrijf.btw}` : '',
      bedrijf.iban ? `IBAN ${bedrijf.iban}` : '',
      bedrijf.bic ? `BIC ${bedrijf.bic}` : '',
    ].filter(Boolean);
    pdf.tekst(L, 48, delen.join('   ·   '), { grootte: 7.5, kleur: GRIJS });
    pdf.tekst(R, 48, `Pagina ${paginaNr} van ${totaal}`, { grootte: 7.5, kleur: GRIJS, rechts: true });
    if (concept) pdf.tekst(L, 34, 'CONCEPT – dit is nog geen geldige factuur', { grootte: 7.5, vet: true, kleur: [0.75, 0.2, 0.15] });
  }

  // ---- Pagina 1: adressen en factuurgegevens ----
  kop(1);
  let y = A4_H - 150;
  pdf.tekst(L, y, isCredit ? 'CREDITFACTUUR' : 'FACTUUR', { grootte: 22, vet: true, kleur: BLAUW });
  if (concept) pdf.tekst(L + tekstBreedte(isCredit ? 'CREDITFACTUUR' : 'FACTUUR', 22, true) + 12, y, 'CONCEPT', { grootte: 12, vet: true, kleur: [0.75, 0.2, 0.15] });

  y -= 34;
  const klantRegels = [
    [klant.naam, true],
    [klant.tav ? `T.a.v. ${klant.tav}` : ''],
    ...String(klant.adres || '')
      .split(/\r?\n/)
      .map((r) => [r.trim()]),
    [[klant.postcode, klant.plaats].filter(Boolean).join('  ')],
    [klant.land && klant.land !== 'NL' ? klant.land : ''],
    [klant.btw_nummer ? `Btw-nr. ${klant.btw_nummer}` : ''],
  ].filter(([t]) => t);
  let yk = y;
  for (const [t, vet] of klantRegels) {
    for (const deel of afbreken(t, 10, 270, !!vet)) {
      pdf.tekst(L, yk, deel, { grootte: 10, vet: !!vet });
      yk -= 13.5;
    }
  }

  const meta = [
    [isCredit ? 'Creditnummer' : 'Factuurnummer', f.nummer || 'concept'],
    ['Factuurdatum', datumNl(f.factuurdatum) || '—'],
    ...(isCredit ? [] : [['Vervaldatum', datumNl(f.vervaldatum) || '—']]),
    ...(creditVanNummer ? [['Betreft factuur', creditVanNummer]] : []),
    ...(f.uw_referentie ? [['Uw referentie', f.uw_referentie]] : []),
    ...(f.onze_referentie ? [['Onze referentie', f.onze_referentie]] : []),
  ];
  let ym = y;
  for (const [k, v] of meta) {
    pdf.tekst(340, ym, k, { grootte: 9, kleur: GRIJS });
    pdf.tekst(R, ym, String(v), { grootte: 9.5, vet: true, rechts: true });
    ym -= 14;
  }
  y = Math.min(yk, ym) - 20;

  // ---- Regels ----
  function tabelKop(yy) {
    pdf.rect(L, yy - 6, R - L, 20, BLAUW);
    const wit = [1, 1, 1];
    pdf.tekst(K.datum + 6, yy, 'Datum', { grootte: 8.5, vet: true, kleur: wit });
    pdf.tekst(K.oms, yy, 'Omschrijving', { grootte: 8.5, vet: true, kleur: wit });
    pdf.tekst(K.aantal, yy, 'Aantal', { grootte: 8.5, vet: true, kleur: wit, rechts: true });
    pdf.tekst(K.prijs, yy, 'Prijs', { grootte: 8.5, vet: true, kleur: wit, rechts: true });
    pdf.tekst(K.btw + 4, yy, 'Btw', { grootte: 8.5, vet: true, kleur: wit });
    pdf.tekst(K.bedrag - 6, yy, 'Bedrag', { grootte: 8.5, vet: true, kleur: wit, rechts: true });
    return yy - 22;
  }

  // Eerst alle regels opmaken, dan over pagina's verdelen.
  const opgemaakt = regels.map((r) => {
    const omsRegels = afbreken(r.omschrijving, 9, omsMax);
    const bedrag = rond((Number(r.aantal) || 0) * (Number(r.prijs) || 0));
    return { r, omsRegels, bedrag, hoogte: Math.max(1, omsRegels.length) * 11.5 + 7 };
  });

  const ONDERGRENS = 90;
  const totaalBlokHoogte = 60 + totalen.btwRegels.length * 15;
  let paginaNr = 1;
  y = tabelKop(y);
  opgemaakt.forEach((o, i) => {
    if (y - o.hoogte < ONDERGRENS) {
      pdf.nieuwePagina();
      paginaNr++;
      kop(paginaNr);
      y = tabelKop(A4_H - 150);
    }
    const r = o.r;
    pdf.tekst(K.datum + 6, y, datumNl(r.datum) ? datumNl(r.datum).slice(0, 5) + '-' + datumNl(r.datum).slice(8, 10) : '', { grootte: 8.5, kleur: GRIJS });
    o.omsRegels.forEach((t, j) => pdf.tekst(K.oms, y - j * 11.5, t, { grootte: 9 }));
    pdf.tekst(K.aantal, y, `${getal(r.aantal)}${r.eenheid ? ' ' + r.eenheid : ''}`, { grootte: 9, rechts: true });
    pdf.tekst(K.prijs, y, euro(r.prijs).replace('€ ', ''), { grootte: 9, rechts: true });
    pdf.tekst(K.btw + 4, y, (BTW[r.btw_code] || BTW.hoog).label, { grootte: 8.5, kleur: GRIJS });
    pdf.tekst(K.bedrag - 6, y, euro(o.bedrag), { grootte: 9, rechts: true });
    y -= o.hoogte;
    pdf.lijn(L, y + 9, R, y + 9);
  });

  // ---- Totalen ----
  if (y - totaalBlokHoogte < ONDERGRENS) {
    pdf.nieuwePagina();
    paginaNr++;
    kop(paginaNr);
    y = A4_H - 160;
  }
  y -= 8;
  const TX = 340;
  pdf.tekst(TX, y, 'Subtotaal excl. btw', { grootte: 9.5, kleur: GRIJS });
  pdf.tekst(R - 6, y, euro(totalen.excl), { grootte: 9.5, rechts: true });
  y -= 15;
  for (const b of totalen.btwRegels) {
    const label = b.code === 'verlegd' ? 'Btw verlegd' : b.code === 'nul' ? 'Btw 0%' : b.code === 'vrij' ? 'Vrijgesteld van btw' : `Btw ${b.label} over ${euro(b.grondslag)}`;
    pdf.tekst(TX, y, label, { grootte: 9.5, kleur: GRIJS });
    pdf.tekst(R - 6, y, euro(b.btw), { grootte: 9.5, rechts: true });
    y -= 15;
  }
  pdf.rect(TX - 8, y - 9, R - TX + 8, 24, [238 / 255, 240 / 255, 246 / 255]);
  pdf.tekst(TX, y, 'Totaal', { grootte: 11, vet: true, kleur: BLAUW });
  pdf.tekst(R - 6, y, euro(totalen.incl), { grootte: 11, vet: true, kleur: BLAUW, rechts: true });
  y -= 40;

  // ---- Btw-teksten en betaalinstructie ----
  const noten = [];
  if (totalen.btwRegels.some((b) => b.code === 'verlegd')) {
    noten.push(
      klant.land && klant.land !== 'NL'
        ? 'Btw verlegd naar de afnemer (intracommunautaire dienst, art. 44 en 196 Btw-richtlijn).'
        : 'Btw verlegd naar de afnemer.'
    );
  }
  if (totalen.btwRegels.some((b) => b.code === 'nul')) noten.push('Btw 0%: dienst buiten Nederland / niet in Nederland belast.');
  if (f.opmerking) noten.push(f.opmerking);
  if (!isCredit && bedrijf.iban) {
    noten.push(
      `Wij verzoeken u het bedrag van ${euro(totalen.incl)} vóór ${datumNl(f.vervaldatum) || 'de vervaldatum'} over te maken op ${bedrijf.iban}` +
        ` t.n.v. ${bedrijf.naam}, onder vermelding van factuurnummer ${f.nummer || '…'}.`
    );
  }
  if (isCredit) noten.push('Het bedrag van deze creditfactuur wordt verrekend of aan u terugbetaald.');
  for (const n of noten) {
    for (const regel of afbreken(n, 9, R - L)) {
      if (y < ONDERGRENS - 10) {
        pdf.nieuwePagina();
        paginaNr++;
        kop(paginaNr);
        y = A4_H - 160;
      }
      pdf.tekst(L, y, regel, { grootte: 9, kleur: GRIJS });
      y -= 12;
    }
    y -= 4;
  }

  // Voeten pas op het eind (nu het aantal pagina's bekend is).
  const totaalPaginas = pdf.paginas.length;
  pdf.paginas.forEach((p, i) => {
    pdf.p = p;
    voet(i + 1, totaalPaginas);
  });
  return pdf.build({ titel: `${isCredit ? 'Creditfactuur' : 'Factuur'} ${f.nummer || 'concept'}` });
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

function adresXml(a) {
  const straat = String(a.adres || '').split(/\r?\n/)[0] || '';
  return `<cac:PostalAddress>
      ${straat ? `<cbc:StreetName>${x(straat)}</cbc:StreetName>` : ''}
      ${a.plaats ? `<cbc:CityName>${x(a.plaats)}</cbc:CityName>` : ''}
      ${a.postcode ? `<cbc:PostalZone>${x(a.postcode)}</cbc:PostalZone>` : ''}
      <cac:Country><cbc:IdentificationCode>${x((a.land || 'NL').toUpperCase().slice(0, 2))}</cbc:IdentificationCode></cac:Country>
    </cac:PostalAddress>`;
}

/**
 * Maakt een UBL-factuur (of UBL-creditnota) met de PDF erin, zodat een
 * boekhoudpakket (Reeleezee, SnelStart) de factuur exact kan overnemen.
 */
export function maakFactuurUbl({ f, klant, bedrijf, regels, pdf, creditVanNummer = null }) {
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
        ${b.code === 'verlegd' ? '<cbc:TaxExemptionReasonCode>VATEX-EU-AE</cbc:TaxExemptionReasonCode><cbc:TaxExemptionReason>Btw verlegd</cbc:TaxExemptionReason>' : ''}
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
      <cbc:Name>${x(bedrijf.naam)}</cbc:Name>
      ${bedrijf.bic ? `<cac:FinancialInstitutionBranch><cbc:ID>${x(bedrijf.bic)}</cbc:ID></cac:FinancialInstitutionBranch>` : ''}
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
