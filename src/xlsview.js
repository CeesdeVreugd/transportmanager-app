// Excel (.xlsx/.xlsm/.xltx) en CSV → HTML-tabel, alleen-lezen.
// Je ziet de waarden zoals Excel ze het laatst heeft berekend; formules
// worden niet opnieuw uitgerekend. Maximaal 2000 rijen × 80 kolommen.
import { openZip, zipPad } from './zip.js';
import { parseXml, wortelEl, kind, kinderen, pad, attr, tekstVan, eerste, leesRelaties, isEl } from './xml.js';

const MAX_RIJEN = 2000;
const MAX_KOLOMMEN = 80;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function kolomLetter(n) {
  let s = '';
  n += 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
function celRef(ref) {
  const m = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(String(ref || '').trim());
  if (!m) return null;
  let k = 0;
  for (const ch of m[1].toUpperCase()) k = k * 26 + (ch.charCodeAt(0) - 64);
  return { r: Number(m[2]) - 1, k: k - 1 };
}

// ---------------------------------------------------------------- kleuren
const INDEX_KLEUREN = [
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF', '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080', '9999FF', '993366', 'FFFFCC', 'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF',
  '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF', '00CCFF', 'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99',
  '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699', '969696', '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333',
];
function metTint(hex, tint) {
  if (!tint) return hex;
  let r = parseInt(hex.slice(0, 2), 16) / 255;
  let g = parseInt(hex.slice(2, 4), 16) / 255;
  let b = parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  let l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  l = tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint;
  const f = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  if (s === 0) r = g = b = l;
  else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = f(p, q, h + 1 / 3);
    g = f(p, q, h);
    b = f(p, q, h - 1 / 3);
  }
  const x = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return `${x(r)}${x(g)}${x(b)}`.toUpperCase();
}
function kleur(el, thema) {
  if (!el) return null;
  if (attr(el, 'auto') === '1') return null;
  let hex = null;
  const rgb = attr(el, 'rgb');
  if (rgb && /^[0-9A-Fa-f]{6,8}$/.test(rgb)) hex = rgb.slice(-6).toUpperCase();
  else if (attr(el, 'theme') != null) hex = thema[Number(attr(el, 'theme'))] || null;
  else if (attr(el, 'indexed') != null) {
    const i = Number(attr(el, 'indexed'));
    if (i === 64 || i === 65) return null; // systeemkleur (automatisch)
    hex = INDEX_KLEUREN[i] || null;
  }
  if (!hex) return null;
  return `#${metTint(hex, Number(attr(el, 'tint')) || 0)}`;
}
function leesThema(z) {
  const t = z.leesTekst('xl/theme/theme1.xml');
  const std = ['FFFFFF', '000000', 'E7E6E6', '44546A', '4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47', '0563C1', '954F72'];
  if (!t) return std;
  const schema = eerste(wortelEl(parseXml(t)), 'clrScheme');
  if (!schema) return std;
  const waarde = (naam) => {
    const el = kind(schema, naam);
    const c = el && kinderen(el)[0];
    if (!c) return null;
    return (attr(c, 'lastClr') || attr(c, 'val') || '').toUpperCase() || null;
  };
  const volgorde = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
  return volgorde.map((n, i) => waarde(n) || std[i]);
}

// ---------------------------------------------------------------- getalnotatie
const INGEBOUWD = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'dd-mm-yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'dd-mm-yyyy h:mm',
  37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 44: '_-€ * #,##0.00_-', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0', 49: '@',
};
const MAANDEN = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];
const DAGEN = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag'];

function splitSecties(fmt) {
  const uit = [];
  let huidig = '';
  let q = false;
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c === '"') q = !q;
    if (c === '\\' && !q) {
      huidig += c + (fmt[i + 1] || '');
      i++;
      continue;
    }
    if (c === ';' && !q) {
      uit.push(huidig);
      huidig = '';
    } else huidig += c;
  }
  uit.push(huidig);
  return uit;
}
// Haalt opmaak-codes zonder letterlijke tekst (voor herkenning).
function kaal(sectie) {
  return sectie.replace(/"[^"]*"/g, '').replace(/\\./g, '').replace(/\[(?!h\]|hh\]|m\]|mm\]|s\]|ss\])[^\]]*\]/gi, '').replace(/_./g, '').replace(/\*./g, '');
}
export function isDatumNotatie(fmt) {
  if (!fmt || fmt === 'General') return false;
  const k = kaal(splitSecties(fmt)[0]);
  return /[dmyhs]/i.test(k.replace(/E[+-]/gi, '')) && !/[0#?]/.test(k.replace(/\.0+/g, ''));
}
function excelDatum(serie, d1904) {
  const ms = Math.round((serie + (d1904 ? 1462 : 0)) * 86400000);
  return new Date(Date.UTC(1899, 11, 30) + ms);
}
function opmaakDatum(d, fmt, serie) {
  const sectie = splitSecties(fmt)[0].replace(/\[[^\]]*\](?=.)/g, (m) => (/^\[(h+|m+|s+)\]$/i.test(m) ? m : ''));
  const tokens = sectie.match(/\[h+\]|\[m+\]|\[s+\]|"[^"]*"|\\.|yyyy|yy|mmmmm|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|AM\/PM|A\/P|\.0+|./gi) || [];
  const ampm = tokens.some((t) => /^(AM\/PM|A\/P)$/i.test(t));
  let uit = '';
  const p2 = (n) => String(n).padStart(2, '0');
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const lt = t.toLowerCase();
    // m na h of vóór s is minuten
    const isMinuut = (lt === 'm' || lt === 'mm') && (tokens.slice(0, i).reverse().find((x) => /^[a-z\[]/i.test(x) && !/^[\s:.\-/,]$/.test(x))?.toLowerCase().replace(/[\[\]]/g, '').startsWith('h') || tokens.slice(i + 1).find((x) => /^[a-z\[]/i.test(x))?.toLowerCase().replace(/[\[\]]/g, '').startsWith('s'));
    if (t.startsWith('"')) uit += t.slice(1, -1);
    else if (t.startsWith('\\')) uit += t.slice(1);
    else if (/^\[h+\]$/i.test(t)) uit += Math.floor(serie * 24);
    else if (/^\[m+\]$/i.test(t)) uit += Math.floor(serie * 1440);
    else if (/^\[s+\]$/i.test(t)) uit += Math.round(serie * 86400);
    else if (lt === 'yyyy') uit += d.getUTCFullYear();
    else if (lt === 'yy') uit += p2(d.getUTCFullYear() % 100);
    else if (isMinuut) uit += lt === 'mm' ? p2(d.getUTCMinutes()) : d.getUTCMinutes();
    else if (lt === 'mmmmm') uit += MAANDEN[d.getUTCMonth()][0];
    else if (lt === 'mmmm') uit += MAANDEN[d.getUTCMonth()];
    else if (lt === 'mmm') uit += MAANDEN[d.getUTCMonth()].slice(0, 3);
    else if (lt === 'mm') uit += p2(d.getUTCMonth() + 1);
    else if (lt === 'm') uit += d.getUTCMonth() + 1;
    else if (lt === 'dddd') uit += DAGEN[d.getUTCDay()];
    else if (lt === 'ddd') uit += DAGEN[d.getUTCDay()].slice(0, 2);
    else if (lt === 'dd') uit += p2(d.getUTCDate());
    else if (lt === 'd') uit += d.getUTCDate();
    else if (lt === 'hh' || lt === 'h') {
      let u = d.getUTCHours();
      if (ampm) u = u % 12 || 12;
      uit += lt === 'hh' ? p2(u) : u;
    } else if (lt === 'ss') uit += p2(d.getUTCSeconds());
    else if (lt === 's') uit += d.getUTCSeconds();
    else if (/^am\/pm$/i.test(t)) uit += d.getUTCHours() < 12 ? 'AM' : 'PM';
    else if (/^a\/p$/i.test(t)) uit += d.getUTCHours() < 12 ? 'A' : 'P';
    else if (/^\.0+$/.test(t)) uit += `,${String(d.getUTCMilliseconds()).padStart(3, '0').slice(0, t.length - 1)}`;
    else uit += t;
  }
  return uit;
}
function algemeen(v) {
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v).replace('-', '−').replace('−', '-');
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-9 || a >= 1e15)) return v.toExponential(5).replace('.', ',');
  return String(Number(v.toPrecision(11))).replace('.', ',');
}
export function opmaakGetal(v, fmt, d1904 = false) {
  if (!fmt || fmt === 'General' || fmt === '@') return algemeen(v);
  if (isDatumNotatie(fmt)) {
    if (v < 0 || v > 2958465) return algemeen(v);
    return opmaakDatum(excelDatum(v, d1904), fmt, v);
  }
  const secties = splitSecties(fmt);
  let sectie = secties[0];
  let negatief = v < 0;
  if (v < 0 && secties.length > 1 && secties[1]) {
    sectie = secties[1];
    negatief = false; // tweede sectie bepaalt zelf de weergave
  } else if (v === 0 && secties.length > 2 && secties[2]) sectie = secties[2];
  const a = Math.abs(v);
  // Letterlijke tekst + valuta uit [$€-413] halen.
  let s = sectie.replace(/\[\$([^\]-]*)(?:-[^\]]*)?\]/g, (m, sym) => `"${sym}"`).replace(/\[[^\]]*\]/g, '');
  if (/E[+-]/i.test(s)) {
    const dec = (s.match(/\.([0#]+)E/i) || [, ''])[1].length;
    return `${negatief ? '-' : ''}${a.toExponential(dec).replace('.', ',').replace('e', 'E').replace(/E\+?(-?)(\d)$/, 'E+0$2').replace('E+-', 'E-')}`;
  }
  const procent = /%/.test(kaal(s));
  const getal = procent ? a * 100 : a;
  const tokens = s.match(/"[^"]*"|\\.|_.|\*.|[0#?,.]+|./g) || [];
  let voor = '';
  let na = '';
  let kern = null;
  for (const t of tokens) {
    const plak = (x) => (kern ? (na += x) : (voor += x));
    if (t.startsWith('"')) plak(t.slice(1, -1));
    else if (t.startsWith('\\')) plak(t.slice(1));
    else if (t.startsWith('_')) plak(' ');
    else if (t.startsWith('*')) continue;
    else if (!kern && /^[0#?,.]+$/.test(t) && /[0#?]/.test(t)) {
      const [int, frac = ''] = t.split('.');
      kern = {
        decimalen: (frac.match(/[0#?]/g) || []).length,
        groepering: /[0#?],+[0#?]/.test(int),
        schaal: 1000 ** (int.match(/,+$/) || [''])[0].length,
      };
    } else plak(t);
  }
  if (!kern) return `${voor}${na}`.trim() || algemeen(v);
  const tekst = new Intl.NumberFormat('nl-NL', { minimumFractionDigits: kern.decimalen, maximumFractionDigits: kern.decimalen, useGrouping: kern.groepering }).format(getal / kern.schaal);
  const nul = !/[1-9]/.test(tekst);
  return `${negatief && !nul ? '-' : ''}${voor}${tekst}${na}`.trim();
}

// ---------------------------------------------------------------- stijlen
function leesStijlen(z, thema) {
  const t = z.leesTekst('xl/styles.xml');
  const leeg = { xfs: [], standaardGrootte: 11 };
  if (!t) return leeg;
  const w = wortelEl(parseXml(t));
  const fmts = {};
  for (const f of kinderen(kind(w, 'numFmts'), 'numFmt')) fmts[attr(f, 'numFmtId')] = attr(f, 'formatCode');
  const fonts = kinderen(kind(w, 'fonts'), 'font').map((f) => ({
    b: !!kind(f, 'b') && attr(kind(f, 'b'), 'val') !== '0',
    i: !!kind(f, 'i') && attr(kind(f, 'i'), 'val') !== '0',
    u: !!kind(f, 'u') && attr(kind(f, 'u'), 'val') !== 'none',
    s: !!kind(f, 'strike') && attr(kind(f, 'strike'), 'val') !== '0',
    sz: Number(attr(kind(f, 'sz'), 'val')) || null,
    kleur: kleur(kind(f, 'color'), thema),
  }));
  const fills = kinderen(kind(w, 'fills'), 'fill').map((f) => {
    const p = kind(f, 'patternFill');
    if (!p || !attr(p, 'patternType') || attr(p, 'patternType') === 'none') return null;
    return kleur(kind(p, 'fgColor'), thema) || kleur(kind(p, 'bgColor'), thema);
  });
  const randen = kinderen(kind(w, 'borders'), 'border').map((b) => {
    const r = {};
    for (const kant of ['left', 'right', 'top', 'bottom']) {
      const k = kind(b, kant);
      const stijl = k && attr(k, 'style');
      if (stijl && stijl !== 'none') r[kant] = `${/medium|thick|double/.test(stijl) ? 2 : 1}px ${stijl === 'double' ? 'double' : /dash|dot/i.test(stijl) ? 'dashed' : 'solid'} ${kleur(kind(k, 'color'), thema) || '#333'}`;
    }
    return r;
  });
  const xfs = kinderen(kind(w, 'cellXfs'), 'xf').map((x) => {
    const id = attr(x, 'numFmtId') || '0';
    const al = kind(x, 'alignment');
    return {
      fmt: fmts[id] ?? INGEBOUWD[id] ?? 'General',
      font: fonts[Number(attr(x, 'fontId')) || 0] || null,
      vul: fills[Number(attr(x, 'fillId')) || 0] || null,
      rand: randen[Number(attr(x, 'borderId')) || 0] || null,
      h: al ? attr(al, 'horizontal') : null,
      v: al ? attr(al, 'vertical') : null,
      wrap: al ? attr(al, 'wrapText') === '1' : false,
      indent: al ? Number(attr(al, 'indent')) || 0 : 0,
    };
  });
  return { xfs, standaardGrootte: fonts[0]?.sz || 11 };
}

function stijlCss(xf, standaardGrootte, isGetal) {
  if (!xf) return isGetal ? 'text-align:right' : '';
  const s = [];
  const f = xf.font;
  if (f) {
    if (f.b) s.push('font-weight:700');
    if (f.i) s.push('font-style:italic');
    if (f.u || f.s) s.push(`text-decoration:${[f.u ? 'underline' : '', f.s ? 'line-through' : ''].filter(Boolean).join(' ')}`);
    if (f.sz && f.sz !== standaardGrootte) s.push(`font-size:${Math.round((f.sz / standaardGrootte) * 100)}%`);
    if (f.kleur && f.kleur !== '#000000') s.push(`color:${f.kleur}`);
  }
  if (xf.vul) s.push(`background:${xf.vul}`);
  if (xf.rand) for (const [kant, w] of Object.entries(xf.rand)) s.push(`border-${kant}:${w}`);
  const h = xf.h && xf.h !== 'general' ? (xf.h === 'centerContinuous' ? 'center' : xf.h === 'justify' || xf.h === 'distributed' ? 'justify' : xf.h === 'fill' ? 'left' : xf.h) : isGetal ? 'right' : null;
  if (h) s.push(`text-align:${h}`);
  if (xf.v) s.push(`vertical-align:${xf.v === 'center' ? 'middle' : xf.v === 'top' ? 'top' : 'bottom'}`);
  if (xf.wrap) s.push('white-space:pre-wrap');
  if (xf.indent) s.push(`padding-left:${6 + xf.indent * 9}px`);
  return s.join(';');
}

// ---------------------------------------------------------------- werkmap
function leesGedeeldeTeksten(z) {
  const t = z.leesTekst('xl/sharedStrings.xml');
  if (!t) return [];
  const w = wortelEl(parseXml(t));
  return kinderen(w, 'si').map((si) => {
    // Alleen <t>-teksten, niet de fonetische (rPh) hulpteksten.
    let s = '';
    for (const k of si.c) {
      if (!isEl(k)) continue;
      if (k.n === 't') s += tekstVan(k);
      else if (k.n === 'r') s += tekstVan(kind(k, 't'));
    }
    return s;
  });
}

export function leesWerkmap(buf) {
  const z = openZip(buf);
  const wbTekst = z.leesTekst('xl/workbook.xml');
  if (!wbTekst) throw new Error('Dit is geen Excel-werkmap.');
  const wb = wortelEl(parseXml(wbTekst));
  const d1904 = ['1', 'true'].includes(String(attr(kind(wb, 'workbookPr'), 'date1904') || ''));
  const rels = leesRelaties(z.leesTekst('xl/_rels/workbook.xml.rels'));
  const bladen = kinderen(kind(wb, 'sheets'), 'sheet')
    .filter((s) => !['hidden', 'veryHidden'].includes(attr(s, 'state')))
    .map((s) => {
      const rel = rels.get(attr(s, 'r:id'));
      return { naam: attr(s, 'name') || 'Blad', pad: rel ? zipPad('xl', rel.doel) : '', grafiek: rel ? /chartsheet/i.test(rel.type) : false };
    });
  return { z, bladen, d1904 };
}

function bladNaarHtml(z, blad, ctx) {
  const t = z.leesTekst(blad.pad);
  if (!t || blad.grafiek) return { html: '<div class="viewer-leeg">Dit tabblad bevat een grafiek of is leeg; die kan hier niet getoond worden.</div>', afgekapt: false };
  const w = wortelEl(parseXml(t));
  const standaardBreedte = Number(attr(kind(w, 'sheetFormatPr'), 'defaultColWidth')) || 8.43;
  const breedtes = [];
  const verborgenKol = new Set();
  for (const c of kinderen(kind(w, 'cols'), 'col')) {
    const van = Number(attr(c, 'min')) - 1;
    const tot = Math.min(Number(attr(c, 'max')) - 1, MAX_KOLOMMEN);
    for (let k = van; k <= tot; k++) {
      if (attr(c, 'hidden') === '1') verborgenKol.add(k);
      if (attr(c, 'width')) breedtes[k] = Number(attr(c, 'width'));
    }
  }
  const cellen = new Map();
  const rijHoogte = {};
  const verborgenRij = new Set();
  let maxRij = -1;
  let maxKol = -1;
  let afgekapt = false;
  let volgendeRij = 0;
  for (const rij of kinderen(kind(w, 'sheetData'), 'row')) {
    const r = attr(rij, 'r') ? Number(attr(rij, 'r')) - 1 : volgendeRij;
    volgendeRij = r + 1;
    if (r >= MAX_RIJEN) {
      afgekapt = true;
      break;
    }
    if (attr(rij, 'hidden') === '1') verborgenRij.add(r);
    if (attr(rij, 'ht') && attr(rij, 'customHeight') === '1') rijHoogte[r] = Number(attr(rij, 'ht'));
    let volgendeKol = 0;
    for (const c of kinderen(rij, 'c')) {
      const ref = celRef(attr(c, 'r'));
      const k = ref ? ref.k : volgendeKol;
      volgendeKol = k + 1;
      if (k >= MAX_KOLOMMEN) {
        afgekapt = true;
        continue;
      }
      const type = attr(c, 't') || 'n';
      const s = Number(attr(c, 's')) || 0;
      const vEl = kind(c, 'v');
      let waarde = vEl ? tekstVan(vEl) : '';
      let tekst = '';
      let getal = false;
      if (type === 's') tekst = ctx.gedeeld[Number(waarde)] ?? '';
      else if (type === 'inlineStr') tekst = tekstVan(kind(c, 'is'));
      else if (type === 'str') tekst = waarde;
      else if (type === 'b') tekst = waarde === '1' ? 'WAAR' : 'ONWAAR';
      else if (type === 'e') tekst = waarde;
      else if (type === 'd') {
        const d = new Date(waarde);
        tekst = Number.isNaN(d.getTime()) ? waarde : opmaakDatum(d, ctx.stijlen.xfs[s]?.fmt && isDatumNotatie(ctx.stijlen.xfs[s].fmt) ? ctx.stijlen.xfs[s].fmt : 'dd-mm-yyyy', 0);
        getal = true;
      } else if (waarde !== '') {
        const n = Number(waarde);
        tekst = Number.isFinite(n) ? opmaakGetal(n, ctx.stijlen.xfs[s]?.fmt, ctx.d1904) : waarde;
        getal = Number.isFinite(n);
      }
      if (tekst === '' && !s) continue;
      cellen.set(`${r}:${k}`, { tekst, s, getal, bool: type === 'b' });
      if (tekst !== '' || ctx.stijlen.xfs[s]?.vul || ctx.stijlen.xfs[s]?.rand) {
        if (r > maxRij) maxRij = r;
        if (k > maxKol) maxKol = k;
      }
    }
  }
  // Samengevoegde cellen
  const samen = new Map();
  const overslaan = new Set();
  for (const m of kinderen(kind(w, 'mergeCells'), 'mergeCell')) {
    const [a, b] = String(attr(m, 'ref') || '').split(':').map(celRef);
    if (!a || !b) continue;
    if (a.r >= MAX_RIJEN || a.k >= MAX_KOLOMMEN) continue;
    const r2 = Math.min(b.r, MAX_RIJEN - 1);
    const k2 = Math.min(b.k, MAX_KOLOMMEN - 1);
    samen.set(`${a.r}:${a.k}`, { rs: r2 - a.r + 1, ks: k2 - a.k + 1 });
    for (let r = a.r; r <= r2; r++) for (let k = a.k; k <= k2; k++) if (r !== a.r || k !== a.k) overslaan.add(`${r}:${k}`);
    if (r2 > maxRij && cellen.has(`${a.r}:${a.k}`)) maxRij = Math.max(maxRij, r2);
    if (k2 > maxKol && cellen.has(`${a.r}:${a.k}`)) maxKol = Math.max(maxKol, k2);
  }
  if (maxRij < 0) return { html: '<div class="viewer-leeg">Dit tabblad is leeg.</div>', afgekapt };
  const px = (wd) => Math.round((wd || standaardBreedte) * 7 + 5);
  let html = '<div class="xls-wrap"><table class="xls"><colgroup><col class="xls-rijnr">';
  for (let k = 0; k <= maxKol; k++) if (!verborgenKol.has(k)) html += `<col style="width:${px(breedtes[k])}px">`;
  html += '</colgroup><thead><tr><th class="xls-hoek"></th>';
  for (let k = 0; k <= maxKol; k++) if (!verborgenKol.has(k)) html += `<th>${kolomLetter(k)}</th>`;
  html += '</tr></thead><tbody>';
  for (let r = 0; r <= maxRij; r++) {
    if (verborgenRij.has(r)) continue;
    html += `<tr${rijHoogte[r] ? ` style="height:${Math.round(rijHoogte[r] * 1.333)}px"` : ''}><th>${r + 1}</th>`;
    for (let k = 0; k <= maxKol; k++) {
      if (verborgenKol.has(k)) continue;
      const sleutel = `${r}:${k}`;
      if (overslaan.has(sleutel)) continue;
      const c = cellen.get(sleutel);
      const sm = samen.get(sleutel);
      const css = c ? stijlCss(ctx.stijlen.xfs[c.s], ctx.stijlen.standaardGrootte, c.getal) + (c.bool ? ';text-align:center' : '') : '';
      html += `<td${sm && sm.rs > 1 ? ` rowspan="${sm.rs}"` : ''}${sm && sm.ks > 1 ? ` colspan="${sm.ks}"` : ''}${css ? ` style="${esc(css)}"` : ''}>${c ? esc(c.tekst) : ''}</td>`;
    }
    html += '</tr>';
  }
  html += '</tbody></table></div>';
  return { html, afgekapt };
}

// Geeft { tabs: [naam], actief, html, afgekapt }
export function excelNaarHtml(buf, { blad = 0 } = {}) {
  const { z, bladen, d1904 } = leesWerkmap(buf);
  if (!bladen.length) return { tabs: [], actief: 0, html: '<div class="viewer-leeg">Deze werkmap heeft geen zichtbare tabbladen.</div>', afgekapt: false };
  const thema = leesThema(z);
  const ctx = { gedeeld: leesGedeeldeTeksten(z), stijlen: leesStijlen(z, thema), d1904 };
  const actief = Math.min(Math.max(0, Number(blad) || 0), bladen.length - 1);
  const { html, afgekapt } = bladNaarHtml(z, bladen[actief], ctx);
  return { tabs: bladen.map((b) => b.naam), actief, html, afgekapt };
}

// ---------------------------------------------------------------- CSV
export function decodeerTekst(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}
export function leesCsv(tekst) {
  const eersteRegel = tekst.slice(0, tekst.indexOf('\n') < 0 ? tekst.length : tekst.indexOf('\n'));
  const telling = [';', ',', '\t', '|'].map((sc) => [sc, eersteRegel.split(sc).length]);
  const sep = telling.sort((a, b) => b[1] - a[1])[0][0];
  const rijen = [];
  let rij = [];
  let veld = '';
  let q = false;
  let afgekapt = false;
  for (let i = 0; i < tekst.length; i++) {
    const c = tekst[i];
    if (q) {
      if (c === '"') {
        if (tekst[i + 1] === '"') {
          veld += '"';
          i++;
        } else q = false;
      } else veld += c;
    } else if (c === '"' && veld === '') q = true;
    else if (c === sep) {
      rij.push(veld);
      veld = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && tekst[i + 1] === '\n') i++;
      rij.push(veld);
      rijen.push(rij);
      rij = [];
      veld = '';
      if (rijen.length >= MAX_RIJEN) {
        afgekapt = i < tekst.length - 1;
        break;
      }
    } else veld += c;
  }
  if (!afgekapt && (veld !== '' || rij.length)) {
    rij.push(veld);
    rijen.push(rij);
  }
  return { rijen, afgekapt };
}
export function csvNaarHtml(buf) {
  const { rijen, afgekapt: rijAf } = leesCsv(decodeerTekst(buf));
  const maxKol = Math.min(MAX_KOLOMMEN, Math.max(0, ...rijen.map((r) => r.length)));
  if (!rijen.length || !maxKol) return { tabs: [], actief: 0, html: '<div class="viewer-leeg">Dit bestand is leeg.</div>', afgekapt: false };
  const isGetal = (s) => /^\s*-?[\d.]*\d(,\d+)?\s*%?\s*$/.test(s) || /^\s*-?\d+(\.\d+)?\s*$/.test(s);
  let html = '<div class="xls-wrap"><table class="xls"><thead><tr><th class="xls-hoek"></th>';
  for (let k = 0; k < maxKol; k++) html += `<th>${kolomLetter(k)}</th>`;
  html += '</tr></thead><tbody>';
  rijen.forEach((r, i) => {
    html += `<tr><th>${i + 1}</th>`;
    for (let k = 0; k < maxKol; k++) {
      const v = r[k] ?? '';
      html += `<td${isGetal(v) ? ' style="text-align:right"' : ''}>${esc(v)}</td>`;
    }
    html += '</tr>';
  });
  html += '</tbody></table></div>';
  return { tabs: [], actief: 0, html, afgekapt: rijAf || rijen.some((r) => r.length > MAX_KOLOMMEN) };
}
