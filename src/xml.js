// Kleine, veilige XML-lezer voor Office-bestanden.
// - Geen DOCTYPE/entiteiten-uitbreiding (zoals defusedxml): een DOCTYPE wordt
//   genegeerd, alleen de vijf standaard-entiteiten en &#…; worden omgezet.
// - Elementen krijgen hun lokale naam (zonder voorvoegsel zoals w: of x:);
//   attributen houden hun volledige naam (r:id, w:val …).
// Knoop: { n: 'p', a: { 'w:val': '…' }, c: [knoop | 'tekst'] }

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function ontsnapXml(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, c) => {
    if (c[0] === '#') {
      const n = c[1] === 'x' ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
    return ENT[c] ?? m;
  });
}

const lokaal = (naam) => {
  const i = naam.indexOf(':');
  return i >= 0 ? naam.slice(i + 1) : naam;
};

export function parseXml(tekst, { maxKnopen = 3_000_000 } = {}) {
  const s = String(tekst || '');
  const wortel = { n: '#doc', a: {}, c: [] };
  const stapel = [wortel];
  let i = 0;
  let knopen = 0;
  const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      const t = s.slice(i);
      if (t.trim()) stapel[stapel.length - 1].c.push(ontsnapXml(t));
      break;
    }
    if (lt > i) {
      const t = s.slice(i, lt);
      stapel[stapel.length - 1].c.push(ontsnapXml(t));
    }
    if (s.startsWith('<!--', lt)) {
      const e = s.indexOf('-->', lt + 4);
      i = e < 0 ? s.length : e + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const e = s.indexOf(']]>', lt + 9);
      stapel[stapel.length - 1].c.push(s.slice(lt + 9, e < 0 ? s.length : e));
      i = e < 0 ? s.length : e + 3;
      continue;
    }
    if (s[lt + 1] === '?') {
      const e = s.indexOf('?>', lt + 2);
      i = e < 0 ? s.length : e + 2;
      continue;
    }
    if (s[lt + 1] === '!') {
      // DOCTYPE en andere declaraties: overslaan (ook een interne subset).
      let diepte = 0;
      let j = lt + 2;
      for (; j < s.length; j++) {
        if (s[j] === '[') diepte++;
        else if (s[j] === ']') diepte--;
        else if (s[j] === '>' && diepte <= 0) break;
      }
      i = j + 1;
      continue;
    }
    let gt = s.indexOf('>', lt);
    if (gt < 0) break;
    // '>' binnen een attribuutwaarde: zorgvuldig zoeken met quotes.
    if (s[lt + 1] !== '/' && /["']/.test(s.slice(lt, gt))) {
      let q = '';
      let j = lt + 1;
      for (; j < s.length; j++) {
        const ch = s[j];
        if (q) {
          if (ch === q) q = '';
        } else if (ch === '"' || ch === "'") q = ch;
        else if (ch === '>') break;
      }
      gt = j;
    }
    if (s[lt + 1] === '/') {
      const naam = lokaal(s.slice(lt + 2, gt).trim());
      // Sluit tot en met het bijbehorende element (vergevingsgezind).
      for (let k = stapel.length - 1; k > 0; k--) {
        if (stapel[k].n === naam) {
          stapel.length = k;
          break;
        }
      }
      i = gt + 1;
      continue;
    }
    let inhoud = s.slice(lt + 1, gt);
    const einde = gt;
    const zelfSluitend = inhoud.endsWith('/');
    if (zelfSluitend) inhoud = inhoud.slice(0, -1);
    const m = inhoud.match(/^([^\s/>]+)/);
    if (!m) {
      i = einde + 1;
      continue;
    }
    const el = { n: lokaal(m[1]), a: {}, c: [] };
    attrRe.lastIndex = m[1].length;
    let am;
    while ((am = attrRe.exec(inhoud))) el.a[am[1]] = ontsnapXml(am[3] ?? am[4] ?? '');
    if (++knopen > maxKnopen) throw new Error('Bestand is te groot om te tonen.');
    stapel[stapel.length - 1].c.push(el);
    if (!zelfSluitend) stapel.push(el);
    i = einde + 1;
  }
  return wortel;
}

// ---- Hulpjes ----
export const isEl = (k) => k && typeof k === 'object';
export function kind(el, naam) {
  if (!el) return null;
  for (const k of el.c) if (isEl(k) && k.n === naam) return k;
  return null;
}
export function kinderen(el, naam) {
  if (!el) return [];
  return el.c.filter((k) => isEl(k) && (!naam || k.n === naam));
}
// Pad van lokale namen: pad(el, 'pPr', 'jc')
export function pad(el, ...namen) {
  let x = el;
  for (const n of namen) {
    x = kind(x, n);
    if (!x) return null;
  }
  return x;
}
// Attribuut op volledige naam, anders op lokale naam.
export function attr(el, naam) {
  if (!el) return undefined;
  if (naam in el.a) return el.a[naam];
  const l = lokaal(naam);
  for (const k in el.a) if (lokaal(k) === l) return el.a[k];
  return undefined;
}
// Alle afstammelingen met deze naam (diepte-eerst).
export function zoekAlle(el, naam, uit = []) {
  if (!el) return uit;
  for (const k of el.c) {
    if (!isEl(k)) continue;
    if (k.n === naam) uit.push(k);
    zoekAlle(k, naam, uit);
  }
  return uit;
}
export function eerste(el, naam) {
  if (!el) return null;
  for (const k of el.c) {
    if (!isEl(k)) continue;
    if (k.n === naam) return k;
    const d = eerste(k, naam);
    if (d) return d;
  }
  return null;
}
export function tekstVan(el) {
  if (!el) return '';
  let t = '';
  for (const k of el.c) t += isEl(k) ? tekstVan(k) : k;
  return t;
}
export function wortelEl(doc) {
  return doc.c.find(isEl) || null;
}
// Relaties (…/_rels/x.rels) → Map(id → { doel, extern })
export function leesRelaties(tekst) {
  const m = new Map();
  if (!tekst) return m;
  const w = wortelEl(parseXml(tekst));
  for (const r of kinderen(w, 'Relationship')) m.set(attr(r, 'Id'), { doel: attr(r, 'Target') || '', extern: attr(r, 'TargetMode') === 'External', type: attr(r, 'Type') || '' });
  return m;
}
