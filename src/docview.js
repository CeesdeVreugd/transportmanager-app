// Word (.docx) → HTML, alleen-lezen, zonder extra pakketten.
// Ondersteund: koppen en stijlen, opmaak, opsommingen en nummering, tabellen
// (ook samengevoegde cellen en arcering), afbeeldingen (ook in tekstvakken),
// links, kop- en voettekst, voetnoten en pagina-einden.
// Veilig: alles wordt ge-escaped, er komt geen script of externe inhoud in de
// uitvoer (afbeeldingen alleen als data-URL uit het bestand zelf).
import { openZip, zipPad } from './zip.js';
import { parseXml, wortelEl, kind, kinderen, attr, tekstVan, isEl, leesRelaties, eerste } from './xml.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const aan = (el) => !!el && !['0', 'false', 'off', 'none'].includes(String(attr(el, 'w:val') ?? '1'));
const twipPx = (t) => Math.round((Number(t) || 0) / 15);
const MAX_AFBEELDING = 10 * 1024 * 1024;
const MAX_AFBEELDINGEN_TOTAAL = 40 * 1024 * 1024;

const MARKEER = { yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', blue: '#0000ff', red: '#ff0000', darkBlue: '#000080', darkCyan: '#008080', darkGreen: '#008000', darkMagenta: '#800080', darkRed: '#800000', darkYellow: '#808000', darkGray: '#808080', lightGray: '#c0c0c0', black: '#000000', white: '#ffffff' };
const OPSOMTEKEN = { '': '•', '': '▪', '': '■', '': '➢', '': '❖', '': '✓', '': '◆', '': '➔', o: '◦', '': '•' };

function hexKleur(v) {
  return v && /^[0-9A-Fa-f]{6}$/.test(v) ? `#${v}` : null;
}

// ---------------------------------------------------------------- stijlen
function leesStijlen(z) {
  const map = new Map();
  let standaardPara = null;
  let basisGrootte = 11;
  const t = z.leesTekst('word/styles.xml');
  if (!t) return { map, standaardPara, basisGrootte };
  const w = wortelEl(parseXml(t));
  const sz = eerste(kind(w, 'docDefaults'), 'sz');
  if (sz) basisGrootte = Number(attr(sz, 'w:val')) / 2 || 11;
  for (const s of kinderen(w, 'style')) {
    const id = attr(s, 'w:styleId');
    const naam = String(attr(kind(s, 'name'), 'w:val') || '').toLowerCase();
    const pPr = kind(s, 'pPr');
    const outline = pPr && kind(pPr, 'outlineLvl') ? Number(attr(kind(pPr, 'outlineLvl'), 'w:val')) : null;
    let kop = null;
    const m = /^(heading|kop)\s*(\d)$/.exec(naam);
    if (m) kop = Number(m[2]);
    else if (naam === 'title' || naam === 'titel') kop = 1;
    else if (naam === 'subtitle' || naam === 'ondertitel') kop = 2;
    else if (outline != null && outline < 6) kop = outline + 1;
    map.set(id, { naam, kop, basis: attr(kind(s, 'basedOn'), 'w:val'), rPr: kind(s, 'rPr'), pPr, type: attr(s, 'w:type') });
    if (attr(s, 'w:type') === 'paragraph' && ['1', 'true'].includes(attr(s, 'w:default'))) standaardPara = id;
  }
  return { map, standaardPara, basisGrootte };
}
function stijlKeten(stijlen, id) {
  const keten = [];
  const gezien = new Set();
  while (id && stijlen.map.has(id) && !gezien.has(id)) {
    gezien.add(id);
    const s = stijlen.map.get(id);
    keten.unshift(s);
    id = s.basis;
  }
  return keten;
}

// ---------------------------------------------------------------- nummering
function leesNummering(z) {
  const t = z.leesTekst('word/numbering.xml');
  const abstract = new Map();
  const nums = new Map();
  if (!t) return { abstract, nums };
  const w = wortelEl(parseXml(t));
  for (const a of kinderen(w, 'abstractNum')) {
    const niveaus = {};
    for (const l of kinderen(a, 'lvl')) {
      niveaus[attr(l, 'w:ilvl')] = {
        fmt: attr(kind(l, 'numFmt'), 'w:val') || 'decimal',
        tekst: attr(kind(l, 'lvlText'), 'w:val') ?? '%1.',
        start: Number(attr(kind(l, 'start'), 'w:val') ?? 1),
        inspring: twipPx(attr(eerste(l, 'ind'), 'w:left') ?? attr(eerste(l, 'ind'), 'w:start') ?? 0),
      };
    }
    abstract.set(attr(a, 'w:abstractNumId'), niveaus);
  }
  for (const n of kinderen(w, 'num')) {
    const overrides = {};
    for (const o of kinderen(n, 'lvlOverride')) {
      const so = kind(o, 'startOverride');
      if (so) overrides[attr(o, 'w:ilvl')] = Number(attr(so, 'w:val'));
    }
    nums.set(attr(n, 'w:numId'), { abstract: attr(kind(n, 'abstractNumId'), 'w:val'), overrides });
  }
  return { abstract, nums };
}
function romeins(n) {
  const r = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let s = '';
  for (const [w, l] of r) while (n >= w) {
    s += l;
    n -= w;
  }
  return s;
}
function letters(n) {
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(97 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
function nummerTekst(waarde, fmt) {
  switch (fmt) {
    case 'lowerLetter': return letters(waarde);
    case 'upperLetter': return letters(waarde).toUpperCase();
    case 'lowerRoman': return romeins(waarde);
    case 'upperRoman': return romeins(waarde).toUpperCase();
    case 'decimalZero': return String(waarde).padStart(2, '0');
    case 'none': return '';
    default: return String(waarde);
  }
}

// ---------------------------------------------------------------- opmaak
function runCss(rPrs, basisGrootte) {
  const st = {};
  for (const r of rPrs) {
    if (!r) continue;
    for (const k of r.c) {
      if (!isEl(k)) continue;
      const v = attr(k, 'w:val');
      switch (k.n) {
        case 'b': st.b = aan(k); break;
        case 'i': st.i = aan(k); break;
        case 'u': st.u = v && v !== 'none'; break;
        case 'strike': case 'dstrike': st.s = aan(k); break;
        case 'caps': st.caps = aan(k); break;
        case 'smallCaps': st.sc = aan(k); break;
        case 'vanish': st.verborgen = aan(k); break;
        case 'color': st.kleur = hexKleur(v); break;
        case 'sz': st.sz = Number(v) / 2 || null; break;
        case 'highlight': st.markeer = MARKEER[v] || null; break;
        case 'shd': { const f = hexKleur(attr(k, 'w:fill')); if (f) st.markeer = f; break; }
        case 'vertAlign': st.va = v; break;
        default: break;
      }
    }
  }
  const css = [];
  if (st.b) css.push('font-weight:700');
  if (st.i) css.push('font-style:italic');
  if (st.u || st.s) css.push(`text-decoration:${[st.u ? 'underline' : '', st.s ? 'line-through' : ''].filter(Boolean).join(' ')}`);
  if (st.caps) css.push('text-transform:uppercase');
  if (st.sc) css.push('font-variant:small-caps');
  if (st.kleur && st.kleur !== '#000000') css.push(`color:${st.kleur}`);
  if (st.sz && Math.abs(st.sz - basisGrootte) > 0.1) css.push(`font-size:${Math.round((st.sz / basisGrootte) * 100)}%`);
  if (st.markeer) css.push(`background:${st.markeer}`);
  return { css: css.join(';'), va: st.va, verborgen: st.verborgen };
}

function afbeeldingType(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// ---------------------------------------------------------------- omzetten
class Omzetter {
  constructor(z) {
    this.z = z;
    this.stijlen = leesStijlen(z);
    this.nummering = leesNummering(z);
    this.tellers = new Map();
    this.voetnoten = [];
    this.voetnootBron = new Map();
    this.afbTotaal = 0;
    this.rels = new Map();
    this.relBasis = 'word';
    for (const soort of ['footnotes', 'endnotes']) {
      const t = z.leesTekst(`word/${soort}.xml`);
      if (!t) continue;
      const w = wortelEl(parseXml(t));
      const rels = leesRelaties(z.leesTekst(`word/_rels/${soort}.xml.rels`));
      for (const n of kinderen(w, soort === 'footnotes' ? 'footnote' : 'endnote')) {
        if (attr(n, 'w:type') && attr(n, 'w:type') !== 'normal') continue;
        this.voetnootBron.set(`${soort}:${attr(n, 'w:id')}`, { el: n, rels });
      }
    }
  }

  metRels(rels, fn) {
    const oud = this.rels;
    this.rels = rels;
    try {
      return fn();
    } finally {
      this.rels = oud;
    }
  }

  blokken(el) {
    let html = '';
    for (const k of el.c) {
      if (!isEl(k)) continue;
      if (k.n === 'p') html += this.paragraaf(k);
      else if (k.n === 'tbl') html += this.tabel(k);
      else if (k.n === 'sdt') html += this.blokken(kind(k, 'sdtContent') || { c: [] });
      else if (k.n === 'customXml' || k.n === 'ins' || k.n === 'smartTag') html += this.blokken(k);
      else if (k.n === 'AlternateContent') html += this.blokken(kind(k, 'Choice') || kind(k, 'Fallback') || { c: [] });
    }
    return html;
  }

  paragraaf(p) {
    const pPr = kind(p, 'pPr');
    const stijlId = attr(kind(pPr, 'pStyle'), 'w:val') || this.stijlen.standaardPara;
    const keten = stijlKeten(this.stijlen, stijlId);
    const kop = keten.reduce((k, s) => (s.kop != null ? s.kop : k), null);
    const stijlRpr = keten.map((s) => s.rPr);
    // Uitlijning, inspringing, arcering (stijl → direct)
    let jc = null;
    let links = 0;
    let vul = null;
    let numPr = null;
    let paginaVoor = false;
    for (const pp of [...keten.map((s) => s.pPr), pPr]) {
      if (!pp) continue;
      const j = attr(kind(pp, 'jc'), 'w:val');
      if (j) jc = j;
      const ind = kind(pp, 'ind');
      if (ind && (attr(ind, 'w:left') ?? attr(ind, 'w:start')) != null) links = twipPx(attr(ind, 'w:left') ?? attr(ind, 'w:start'));
      const shd = hexKleur(attr(kind(pp, 'shd'), 'w:fill'));
      if (shd) vul = shd;
      if (kind(pp, 'numPr')) numPr = kind(pp, 'numPr');
      if (kind(pp, 'pageBreakBefore') && aan(kind(pp, 'pageBreakBefore'))) paginaVoor = true;
    }
    const inhoud = this.inline(p, stijlRpr);
    const css = [];
    if (jc) css.push(`text-align:${jc === 'both' || jc === 'distribute' ? 'justify' : jc === 'center' ? 'center' : jc === 'right' || jc === 'end' ? 'right' : 'left'}`);
    if (vul) css.push(`background:${vul};padding:2px 4px`);
    let voorvoegsel = '';
    if (numPr) {
      const ilvl = attr(kind(numPr, 'ilvl'), 'w:val') || '0';
      const numId = attr(kind(numPr, 'numId'), 'w:val');
      const num = this.nummering.nums.get(numId);
      const niveaus = num && this.nummering.abstract.get(num.abstract);
      const niv = niveaus && niveaus[ilvl];
      if (niv && numId !== '0') {
        let t = this.tellers.get(numId);
        if (!t) this.tellers.set(numId, (t = {}));
        const lvl = Number(ilvl);
        const start = num.overrides[ilvl] ?? niv.start;
        t[lvl] = t[lvl] == null ? start : t[lvl] + 1;
        for (const k of Object.keys(t)) if (Number(k) > lvl) delete t[k];
        let tekst;
        if (niv.fmt === 'bullet') tekst = OPSOMTEKEN[niv.tekst] ?? (niv.tekst && niv.tekst.charCodeAt(0) >= 0xf000 ? '•' : niv.tekst || '•');
        else
          tekst = niv.tekst.replace(/%(\d)/g, (m, d) => {
            const l = Number(d) - 1;
            const nl = niveaus[String(l)];
            const w = t[l] ?? (nl ? nl.start : 1);
            return nummerTekst(w, (nl || niv).fmt);
          });
        voorvoegsel = `<span class="doc-num">${esc(tekst)}</span>`;
        links = Math.max(links, niv.inspring || (lvl + 1) * 24);
      }
    }
    if (links) css.push(`padding-left:${links}px`);
    const stijl = css.length ? ` style="${css.join(';')}"` : '';
    const pe = paginaVoor ? '<div class="doc-pagina-einde" aria-hidden="true"></div>' : '';
    const leeg = !inhoud.replace(/<span class="doc-pe"[^>]*><\/span>/g, '').trim();
    if (kop && !leeg) return `${pe}<h${Math.min(kop, 6)}${stijl}>${voorvoegsel}${inhoud}</h${Math.min(kop, 6)}>`;
    if (voorvoegsel) return `${pe}<p class="doc-li"${stijl}>${voorvoegsel}${inhoud}</p>`;
    return `${pe}<p${stijl}>${leeg ? `${inhoud}&nbsp;` : inhoud}</p>`;
  }

  inline(el, stijlRpr, link = null) {
    let html = '';
    for (const k of el.c) {
      if (!isEl(k)) continue;
      switch (k.n) {
        case 'r':
          html += this.run(k, stijlRpr);
          break;
        case 'hyperlink': {
          const rel = attr(k, 'r:id') ? this.rels.get(attr(k, 'r:id')) : null;
          const doel = rel && rel.extern && /^(https?:|mailto:)/i.test(rel.doel) ? rel.doel : null;
          const binnen = this.inline(k, stijlRpr);
          html += doel ? `<a href="${esc(doel)}" target="_blank" rel="noopener noreferrer">${binnen}</a>` : binnen;
          break;
        }
        case 'ins': case 'smartTag': case 'customXml': case 'fldSimple': case 'bdo': case 'dir':
          html += this.inline(k, stijlRpr);
          break;
        case 'sdt':
          html += this.inline(kind(k, 'sdtContent') || { c: [] }, stijlRpr);
          break;
        case 'AlternateContent':
          html += this.inline(kind(k, 'Choice') || kind(k, 'Fallback') || { c: [] }, stijlRpr);
          break;
        case 'oMath': case 'oMathPara':
          html += `<span class="doc-formule">${esc(tekstVan(k))}</span>`;
          break;
        default:
          break;
      }
    }
    return html;
  }

  run(r, stijlRpr) {
    const rPr = kind(r, 'rPr');
    const charStijl = attr(kind(rPr, 'rStyle'), 'w:val');
    const rPrs = [...stijlRpr, ...stijlKeten(this.stijlen, charStijl).map((s) => s.rPr), rPr];
    const { css, va, verborgen } = runCss(rPrs, this.stijlen.basisGrootte);
    if (verborgen) return '';
    let html = '';
    for (const k of r.c) {
      if (!isEl(k)) continue;
      switch (k.n) {
        case 't': html += esc(tekstVan(k)); break;
        case 'tab': case 'ptab': html += '<span class="doc-tab">\t</span>'; break;
        case 'br':
          html += attr(k, 'w:type') === 'page' ? '<span class="doc-pe" aria-hidden="true"></span>' : '<br>';
          break;
        case 'cr': html += '<br>'; break;
        case 'noBreakHyphen': html += '‑'; break;
        case 'softHyphen': html += '&shy;'; break;
        case 'lastRenderedPageBreak': break;
        case 'drawing': html += this.tekening(k); break;
        case 'pict': case 'object': html += this.vml(k); break;
        case 'AlternateContent': html += this.run({ c: (kind(k, 'Choice') || kind(k, 'Fallback') || { c: [] }).c }, stijlRpr); break;
        case 'footnoteReference': case 'endnoteReference': {
          const soort = k.n === 'footnoteReference' ? 'footnotes' : 'endnotes';
          const bron = this.voetnootBron.get(`${soort}:${attr(k, 'w:id')}`);
          if (bron) {
            this.voetnoten.push(bron);
            const n = this.voetnoten.length;
            html += `<sup class="doc-vn"><a href="#vn${n}" id="vnr${n}">${n}</a></sup>`;
          }
          break;
        }
        case 'sym': {
          const c = parseInt(attr(k, 'w:char') || '', 16);
          if (c) html += esc(OPSOMTEKEN[String.fromCharCode(c)] ?? (c >= 0xf000 ? '' : String.fromCharCode(c)));
          break;
        }
        default: break;
      }
    }
    if (!html) return '';
    if (va === 'superscript') html = `<sup>${html}</sup>`;
    else if (va === 'subscript') html = `<sub>${html}</sub>`;
    return css ? `<span style="${css}">${html}</span>` : html;
  }

  afbeelding(relId, breedte, hoogte) {
    const rel = this.rels.get(relId);
    if (!rel || rel.extern) return '';
    const data = this.z.lees(zipPad(this.relBasis, rel.doel));
    const type = afbeeldingType(data);
    if (!data || !type) return '<span class="doc-afb-leeg">[afbeelding]</span>';
    if (data.length > MAX_AFBEELDING || this.afbTotaal + data.length > MAX_AFBEELDINGEN_TOTAAL) return '<span class="doc-afb-leeg">[afbeelding te groot]</span>';
    this.afbTotaal += data.length;
    const maat = breedte ? ` width="${Math.round(breedte)}"${hoogte ? ` height="${Math.round(hoogte)}"` : ''}` : '';
    return `<img class="doc-afb" src="data:${type};base64,${data.toString('base64')}"${maat} alt="">`;
  }

  tekening(d) {
    let html = '';
    const ext = eerste(d, 'extent');
    const b = ext ? Number(attr(ext, 'cx')) / 9525 : 0;
    const h = ext ? Number(attr(ext, 'cy')) / 9525 : 0;
    const txbx = eerste(d, 'txbxContent');
    if (txbx) html += `<div class="doc-tekstvak">${this.blokken(txbx)}</div>`;
    const blip = eerste(d, 'blip');
    if (blip && attr(blip, 'r:embed')) html += this.afbeelding(attr(blip, 'r:embed'), b, h);
    return html;
  }

  vml(p) {
    let html = '';
    const txbx = eerste(p, 'txbxContent');
    if (txbx) html += `<div class="doc-tekstvak">${this.blokken(txbx)}</div>`;
    const img = eerste(p, 'imagedata');
    if (img && attr(img, 'r:id')) {
      const shape = eerste(p, 'shape');
      const stijl = String(attr(shape, 'style') || '');
      const pt = (n) => {
        const m = new RegExp(`${n}:\\s*([\\d.]+)pt`).exec(stijl);
        return m ? Number(m[1]) * 1.333 : 0;
      };
      html += this.afbeelding(attr(img, 'r:id'), pt('width'), pt('height'));
    }
    return html;
  }

  tabel(tbl) {
    const tblPr = kind(tbl, 'tblPr');
    const stijl = String(attr(kind(tblPr, 'tblStyle'), 'w:val') || '');
    const randen = kind(tblPr, 'tblBorders');
    const metRand = /grid|raster|tabel|table/i.test(stijl) || (randen && kinderen(randen).some((b) => !['nil', 'none'].includes(attr(b, 'w:val'))));
    // Rijen met (kolom, span, vMerge) opbouwen, dan rowspan uitrekenen.
    const rijen = [];
    for (const tr of kinderen(tbl, 'tr').concat(...kinderen(tbl, 'sdt').map((s) => kinderen(kind(s, 'sdtContent'), 'tr')))) {
      const cellen = [];
      let kol = 0;
      const trPr = kind(tr, 'trPr');
      const voor = Number(attr(kind(trPr, 'gridBefore'), 'w:val')) || 0;
      kol += voor;
      const tcs = [];
      for (const k of tr.c) {
        if (!isEl(k)) continue;
        if (k.n === 'tc') tcs.push(k);
        else if (k.n === 'sdt') tcs.push(...kinderen(kind(k, 'sdtContent'), 'tc'));
      }
      for (const tc of tcs) {
        const tcPr = kind(tc, 'tcPr');
        const span = Number(attr(kind(tcPr, 'gridSpan'), 'w:val')) || 1;
        const vm = kind(tcPr, 'vMerge');
        cellen.push({ tc, kol, span, vm: vm ? (attr(vm, 'w:val') === 'restart' ? 'restart' : 'continue') : null, rowspan: 1, vul: hexKleur(attr(kind(tcPr, 'shd'), 'w:fill')), breedte: kind(tcPr, 'tcW') && attr(kind(tcPr, 'tcW'), 'w:type') === 'dxa' ? twipPx(attr(kind(tcPr, 'tcW'), 'w:w')) : 0 });
        kol += span;
      }
      rijen.push({ cellen, kop: !!kind(trPr, 'tblHeader') });
    }
    const actief = new Map();
    for (const rij of rijen) {
      for (const c of rij.cellen) {
        if (c.vm === 'continue' && actief.has(c.kol)) {
          actief.get(c.kol).rowspan++;
          c.overslaan = true;
        } else if (c.vm === 'restart') actief.set(c.kol, c);
        else actief.delete(c.kol);
      }
    }
    let html = `<div class="doc-tabelwrap"><table class="doc-tabel${metRand ? ' met-rand' : ''}"><tbody>`;
    for (const rij of rijen) {
      html += '<tr>';
      for (const c of rij.cellen) {
        if (c.overslaan) continue;
        const css = [c.vul ? `background:${c.vul}` : '', c.breedte ? `width:${c.breedte}px` : ''].filter(Boolean).join(';');
        const tag = rij.kop ? 'th' : 'td';
        html += `<${tag}${c.span > 1 ? ` colspan="${c.span}"` : ''}${c.rowspan > 1 ? ` rowspan="${c.rowspan}"` : ''}${css ? ` style="${css}"` : ''}>${this.blokken(c.tc)}</${tag}>`;
      }
      html += '</tr>';
    }
    return `${html}</tbody></table></div>`;
  }

  deel(relId, basisRels) {
    const rel = basisRels.get(relId);
    if (!rel) return '';
    const padInZip = zipPad('word', rel.doel);
    const t = this.z.leesTekst(padInZip);
    if (!t) return '';
    const naam = padInZip.split('/').pop();
    const rels = leesRelaties(this.z.leesTekst(`word/_rels/${naam}.rels`));
    return this.metRels(rels, () => this.blokken(wortelEl(parseXml(t))));
  }
}

export function docxNaarHtml(buf) {
  const z = openZip(buf);
  // Hoofddocument via [Content_Types] of de standaardnaam.
  const hoofd = z.heeft('word/document.xml') ? 'word/document.xml' : z.namen.find((n) => /^word\/document\d*\.xml$/i.test(n));
  if (!hoofd) throw new Error('Dit is geen Word-document.');
  const doc = wortelEl(parseXml(z.leesTekst(hoofd)));
  const body = kind(doc, 'body');
  if (!body) throw new Error('Leeg of beschadigd Word-document.');
  const o = new Omzetter(z);
  const rels = leesRelaties(z.leesTekst(`word/_rels/${hoofd.split('/').pop()}.rels`));
  o.rels = rels;
  // Kop- en voettekst van de laatste sectie (standaardvariant).
  const sect = kind(body, 'sectPr');
  const ref = (soort) => {
    const refs = kinderen(sect, soort);
    const r = refs.find((x) => attr(x, 'w:type') === 'default') || refs[0];
    return r ? attr(r, 'r:id') : null;
  };
  const kop = sect && ref('headerReference') ? o.deel(ref('headerReference'), rels) : '';
  const romp = o.blokken(body);
  const voet = sect && ref('footerReference') ? o.deel(ref('footerReference'), rels) : '';
  // Voetnoten (ook die in voetnoten zelf verwijzen) achteraan.
  let noten = '';
  for (let i = 0; i < o.voetnoten.length && i < 500; i++) {
    const vn = o.voetnoten[i];
    const inhoud = o.metRels(vn.rels, () => o.blokken(vn.el));
    noten += `<li id="vn${i + 1}">${inhoud} <a href="#vnr${i + 1}" class="doc-vn-terug" aria-label="Terug naar de tekst">↩</a></li>`;
  }
  const basis = o.stijlen.basisGrootte;
  return `<article class="doc-pagina" style="font-size:${Math.round((basis / 11) * 100) / 100 * 15}px">${
    kop.replace(/<p>&nbsp;<\/p>/g, '').trim() ? `<header class="doc-kop">${kop}</header>` : ''
  }<div class="doc-romp">${romp}</div>${noten ? `<section class="doc-voetnoten"><ol>${noten}</ol></section>` : ''}${
    voet.replace(/<p>&nbsp;<\/p>/g, '').trim() ? `<footer class="doc-voet">${voet}</footer>` : ''
  }</article>`;
}
