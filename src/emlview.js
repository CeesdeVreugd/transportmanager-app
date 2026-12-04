// E-mail (.eml) lezen: kopregels, tekst en bijlagen.
// De HTML van een mail wordt nooit direct in de app-pagina gezet, maar in een
// afgeschermd iframe met sandbox en een eigen CSP getoond (zie viewers.js).
// Ingesloten afbeeldingen (cid:) gaan mee als data-URL (max. 4 MB per stuk);
// externe plaatjes worden niet geladen (dus ook geen leesbevestiging).

const MAX_CID = 4 * 1024 * 1024;
const MAX_DELEN = 500;

function decoder(charset) {
  const c = String(charset || 'utf-8').trim().toLowerCase().replace(/^"|"$/g, '');
  const naam = c === 'us-ascii' || c === 'ascii' ? 'windows-1252' : c === 'latin1' ? 'iso-8859-1' : c;
  try {
    return new TextDecoder(naam);
  } catch {
    return new TextDecoder('utf-8');
  }
}

// RFC 2047: =?charset?B|Q?…?=
export function decodeerKop(s) {
  return String(s || '')
    .replace(/(=\?[^?]+\?[bqBQ]\?[^?]*\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bqBQ])\?([^?]*)\?=/g, (m, cs, enc, data) => {
      try {
        const bytes = enc.toUpperCase() === 'B' ? Buffer.from(data, 'base64') : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
        return decoder(cs).decode(bytes);
      } catch {
        return m;
      }
    });
}

function splitKoppen(buf) {
  // Kop en body scheiden op de eerste lege regel.
  let i = buf.indexOf('\r\n\r\n');
  let sep = 4;
  const j = buf.indexOf('\n\n');
  if (i < 0 || (j >= 0 && j < i)) {
    i = j;
    sep = 2;
  }
  const kopTekst = i < 0 ? buf.toString('latin1') : buf.subarray(0, i).toString('latin1');
  const body = i < 0 ? Buffer.alloc(0) : buf.subarray(i + sep);
  const koppen = [];
  for (const regel of kopTekst.split(/\r?\n/)) {
    if (/^[ \t]/.test(regel) && koppen.length) koppen[koppen.length - 1][1] += ` ${regel.trim()}`;
    else {
      const d = regel.indexOf(':');
      if (d > 0) koppen.push([regel.slice(0, d).trim().toLowerCase(), regel.slice(d + 1).trim()]);
    }
  }
  return { koppen, body };
}
const kopWaarde = (koppen, naam) => (koppen.find(([k]) => k === naam) || [])[1] || '';

// "text/html; charset=utf-8; name=…" → { waarde, params }
function parseParams(s) {
  const delen = [];
  let huidig = '';
  let q = false;
  for (const c of String(s || '')) {
    if (c === '"') q = !q;
    if (c === ';' && !q) {
      delen.push(huidig);
      huidig = '';
    } else huidig += c;
  }
  delen.push(huidig);
  const params = {};
  const vervolg = {};
  for (const d of delen.slice(1)) {
    const i = d.indexOf('=');
    if (i < 0) continue;
    let k = d.slice(0, i).trim().toLowerCase();
    let v = d.slice(i + 1).trim().replace(/^"|"$/g, '');
    // RFC 2231: name*=utf-8''…  en name*0*=…
    const m = /^([^*]+)\*(\d+)?(\*)?$/.exec(k);
    if (m) {
      if (m[3] || (!m[2] && k.endsWith('*'))) {
        const enc = /^([^']*)'[^']*'(.*)$/.exec(v);
        const ruw = enc ? enc[2] : v;
        const bytes = Buffer.from(ruw.replace(/%([0-9A-Fa-f]{2})/g, (x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
        v = decoder(enc ? enc[1] : vervolg[m[1]]?.cs || 'utf-8').decode(bytes);
        if (enc) (vervolg[m[1]] ||= {}).cs = enc[1];
      }
      k = m[1];
      if (m[2] != null) {
        (vervolg[k] ||= { delen: [] }).delen ||= [];
        vervolg[k].delen[Number(m[2])] = v;
        continue;
      }
    }
    params[k] = decodeerKop(v);
  }
  for (const [k, w] of Object.entries(vervolg)) if (w.delen) params[k] = w.delen.join('');
  return { waarde: delen[0].trim().toLowerCase(), params };
}

function decodeerBody(body, enc) {
  const e = String(enc || '').toLowerCase().trim();
  if (e === 'base64') return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (e === 'quoted-printable') {
    const s = body.toString('latin1').replace(/=\r?\n/g, '');
    return Buffer.from(s.replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
  }
  return body;
}

function parseDeel(buf, delen, diepte = 0) {
  if (delen.length > MAX_DELEN || diepte > 20) return;
  const { koppen, body } = splitKoppen(buf);
  const ct = parseParams(kopWaarde(koppen, 'content-type') || 'text/plain; charset=us-ascii');
  const cd = parseParams(kopWaarde(koppen, 'content-disposition'));
  if (ct.waarde.startsWith('multipart/') && ct.params.boundary) {
    const grens = Buffer.from(`--${ct.params.boundary}`, 'latin1');
    let p = body.indexOf(grens);
    while (p >= 0) {
      let start = p + grens.length;
      if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // --grens-- (einde)
      if (body[start] === 0x0d) start++;
      if (body[start] === 0x0a) start++;
      const volgende = body.indexOf(grens, start);
      let eind = volgende < 0 ? body.length : volgende;
      if (body[eind - 1] === 0x0a) eind--;
      if (body[eind - 1] === 0x0d) eind--;
      parseDeel(body.subarray(start, eind), delen, diepte + 1);
      p = volgende;
    }
    return;
  }
  const data = decodeerBody(body, kopWaarde(koppen, 'content-transfer-encoding'));
  const naam = cd.params.filename || ct.params.name || '';
  const cid = kopWaarde(koppen, 'content-id').replace(/^<|>$/g, '').trim();
  const bijlage = cd.waarde === 'attachment' || (!!naam && !ct.waarde.startsWith('text/')) || (!ct.waarde.startsWith('text/') && ct.waarde !== 'message/rfc822' && !cid);
  delen.push({ type: ct.waarde, charset: ct.params.charset, naam: decodeerKop(naam), cid, inline: cd.waarde === 'inline', bijlage: bijlage || (cd.waarde === 'attachment'), data });
}

// Geeft { koppen: {onderwerp, van, aan, cc, datum}, html, tekst, bijlagen: [{naam, type, grootte, index}] }
export function leesEml(buf) {
  const { koppen } = splitKoppen(buf);
  const delen = [];
  parseDeel(buf, delen);
  const tekstDeel = (soort) => delen.find((d) => d.type === soort && !(d.bijlage && d.naam));
  const htmlDeel = tekstDeel('text/html');
  const plainDeel = tekstDeel('text/plain');
  const dec = (d) => (d ? decoder(d.charset).decode(d.data) : '');
  const bijlagen = [];
  delen.forEach((d, index) => {
    if (d === htmlDeel || d === plainDeel) return;
    // Ingesloten afbeelding waarnaar de HTML verwijst: geen losse bijlage.
    if (d.cid && htmlDeel && dec(htmlDeel).includes(`cid:${d.cid}`)) return;
    if (!d.bijlage && d.type.startsWith('text/')) return;
    bijlagen.push({ naam: d.naam || (d.type === 'message/rfc822' ? 'bericht.eml' : `bijlage-${index + 1}`), type: d.type, grootte: d.data.length, index });
  });
  return {
    koppen: {
      onderwerp: decodeerKop(kopWaarde(koppen, 'subject')),
      van: decodeerKop(kopWaarde(koppen, 'from')),
      aan: decodeerKop(kopWaarde(koppen, 'to')),
      cc: decodeerKop(kopWaarde(koppen, 'cc')),
      datum: kopWaarde(koppen, 'date'),
    },
    html: htmlDeel ? dec(htmlDeel) : '',
    tekst: plainDeel ? dec(plainDeel) : '',
    bijlagen,
    delen,
  };
}

// HTML van de mail klaarmaken voor het afgeschermde iframe: cid: → data-URL,
// alle andere externe bronnen eruit. (De CSP van het iframe blokkeert ze ook.)
export function mailHtmlVoorIframe(mail) {
  const cids = new Map();
  for (const d of mail.delen) if (d.cid && d.data.length <= MAX_CID && /^image\//.test(d.type)) cids.set(d.cid, `data:${d.type};base64,${d.data.toString('base64')}`);
  let html = mail.html || '';
  html = html.replace(/cid:([^"'\s)>]+)/gi, (m, id) => cids.get(id) || cids.get(decodeURIComponent(id)) || '');
  // Scripts en externe verwijzingen onschadelijk maken (de CSP doet de rest).
  html = html
    .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<(iframe|object|embed|frame|frameset|meta|base|link)\b[^>]*>/gi, '')
    .replace(/\s(src|background|poster)\s*=\s*("https?:[^"]*"|'https?:[^']*'|https?:[^\s>]+)/gi, ' data-geblokkeerd-$1=""');
  const kop = '<meta charset="utf-8"><base target="_blank"><style>body{font:14px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#222;margin:12px;word-wrap:break-word}img{max-width:100%;height:auto}</style>';
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}${kop}`) : `<!DOCTYPE html><html><head>${kop}</head><body>${html}</body></html>`;
}
