// Viewers (zoals WorkPortal): PDF, Excel/CSV, Word, e-mail en afbeelding.
// Alles alleen-lezen, met dezelfde bovenbalk (Terug, Downloaden, titel).
// Een bestand opent alleen via een eigen route van de app, dus inloggen en
// rechten gelden altijd:
//   /pdf         PDF.js in de browser (public/pdfjs), niets van internet
//   /excel       .xlsx/.xlsm/.xltx/.csv → HTML op de server (xlsview.js)
//   /word        .docx → HTML op de server (docview.js)
//   /mail        .eml → kopregels, tekst en bijlagen (emlview.js)
//   /afbeelding  jpg/png/gif/webp/bmp, klik om in te zoomen
// Excel, Word en e-mail worden op de server omgezet; de browser krijgt alleen
// die HTML, nooit het originele bestand om uit te voeren.
import { escapeHtml as e, headHtml, icoon, APP_VERSIE } from './render.js';
import { excelNaarHtml, csvNaarHtml } from './xlsview.js';
import { docxNaarHtml } from './docview.js';
import { leesEml, mailHtmlVoorIframe } from './emlview.js';

// ---------------------------------------------------------------- bronnen
// Modules registreren welke eigen paden een bestand opleveren, mét hun eigen
// rechtencontrole. resolver(match, gebruiker, url) → { data: Buffer, naam } | null
const BRONNEN = [];
export function registreerBron(patroon, resolver) {
  BRONNEN.push({ patroon, resolver });
}

// src moet een eigen pad zijn; externe of //-adressen worden geweigerd.
export function veiligSrc(src) {
  const s = String(src || '');
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || /[\u0000-\u001f\u007f]/.test(s) || s.length > 2000) return null;
  try {
    const u = new URL(s, 'http://app.local');
    if (u.host !== 'app.local') return null;
    return u.pathname + u.search;
  } catch {
    return null;
  }
}
// Terug-adres (safe_path): alleen een eigen pad, anders de startpagina.
export function veiligPad(p) {
  return veiligSrc(p) || '/';
}

export async function leesBron(src, gebruiker, diepte = 0) {
  const schoon = veiligSrc(src);
  if (!schoon || diepte > 3) return null;
  const u = new URL(schoon, 'http://app.local');
  for (const { patroon, resolver } of BRONNEN) {
    const m = u.pathname.match(patroon);
    if (m) return (await resolver(m, gebruiker, u, diepte)) || null;
  }
  return null;
}

// ---------------------------------------------------------------- bestandstype → viewer
const EXT_VIEWER = {
  pdf: 'pdf',
  xlsx: 'excel', xlsm: 'excel', xltx: 'excel', xltm: 'excel', csv: 'excel',
  docx: 'word', docm: 'word', dotx: 'word', dotm: 'word',
  eml: 'mail',
  jpg: 'afbeelding', jpeg: 'afbeelding', png: 'afbeelding', gif: 'afbeelding', webp: 'afbeelding', bmp: 'afbeelding',
};
export function viewerVoorNaam(naam) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(naam || ''));
  return m ? EXT_VIEWER[m[1].toLowerCase()] || null : null;
}
const MIME_VIEWER = {
  'application/pdf': 'pdf',
  'text/csv': 'excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'excel',
  'application/vnd.ms-excel.sheet.macroenabled.12': 'excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'word',
  'message/rfc822': 'mail',
};
function viewerVoorBijlage(b) {
  return viewerVoorNaam(b.naam) || MIME_VIEWER[b.type] || (/^image\/(jpeg|png|gif|webp|bmp)$/.test(b.type) ? 'afbeelding' : null);
}

// Link naar een viewer. terug = de pagina waar je vandaan komt.
export function viewerUrl(viewer, src, { terug = '', titel = '' } = {}) {
  const p = new URLSearchParams({ src });
  if (terug) p.set('terug', terug);
  if (titel) p.set('titel', titel);
  return `/${viewer}?${p.toString()}`;
}
export function metDownload(src) {
  return `${src}${src.includes('?') ? '&' : '?'}download=1`;
}
// Attributen voor een <a> naar een bestand: normale klik → viewer (app.js),
// Ctrl/Cmd/middelste muisknop → het bestand zelf in een nieuw tabblad.
export function viewerAttr(viewer, titel) {
  return viewer ? ` data-viewer="${e(viewer)}"${titel ? ` data-titel="${e(titel)}"` : ''}` : '';
}

// ---------------------------------------------------------------- pagina
function bovenbalk({ titel, terug, src, extra = '', download = true }) {
  return `<header class="viewer-balk">
  <a class="btn sm" href="${e(terug)}" data-viewer-terug>← Terug</a>
  <div class="viewer-titel" title="${e(titel)}">${e(titel)}</div>
  <div class="viewer-knoppen">${extra}${download && src ? `<a class="btn sm" href="${e(metDownload(src))}" download>${icoon('download')}<span class="hide-m">Downloaden</span></a>` : ''}</div>
</header>`;
}
function viewerPagina({ titel, klasse = '', balk, inhoud, scripts = '' }) {
  return `<!DOCTYPE html><html lang="nl"><head>${headHtml(titel)}</head>
<body class="viewer-body ${klasse}">
${balk}
<main class="viewer-inhoud">${inhoud}</main>
<script src="/viewer.js?v=${APP_VERSIE}" defer></script>${scripts}
</body></html>`;
}
function foutPagina(h, res, { titel, terug, src, melding, status = 400 }) {
  return h.stuurHtml(
    res,
    status,
    viewerPagina({
      titel: titel || 'Bestand',
      balk: bovenbalk({ titel: titel || 'Bestand', terug, src, download: !!src && status !== 404 }),
      inhoud: `<div class="viewer-fout"><b>${e(melding)}</b>${src && status !== 404 ? `<p><a class="btn primary" href="${e(metDownload(src))}" download>${icoon('download')}Bestand downloaden</a></p>` : ''}</div>`,
    })
  );
}
const naamUitSrc = (src) => decodeURIComponent(String(src).split('?')[0].split('/').pop() || 'Bestand');

function grootte(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} kB`;
  return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
}
function mailDatum(s) {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Herkent het type aan de inhoud (inline_type): een PDF moet met %PDF beginnen.
function inhoudType(data) {
  if (!data || data.length < 4) return null;
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (data.length > 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp';
  return null;
}

// Mailbijlage als bron, zodat ook de bijlage van een bijlage in de juiste viewer opent.
registreerBron(/^\/mail\/bijlage$/, async (m, gebruiker, u, diepte) => {
  const bron = await leesBron(u.searchParams.get('src'), gebruiker, diepte + 1);
  if (!bron) return null;
  const mail = leesEml(bron.data);
  const deel = mail.delen[Number(u.searchParams.get('n'))];
  if (!deel || !mail.bijlagen.some((b) => b.index === Number(u.searchParams.get('n')))) return null;
  return { data: deel.data, naam: deel.naam || 'bijlage', type: deel.type };
});

// ---------------------------------------------------------------- routes
export async function behandelViewers(req, res, url, gebruiker, h) {
  const { pathname } = url;
  if (!['/pdf', '/excel', '/word', '/mail', '/afbeelding', '/mail/inhoud', '/mail/bijlage'].includes(pathname)) return false;
  if (req.method !== 'GET') return h.stuurHtml(res, 405, 'Niet toegestaan.'), true;
  const ruweSrc = url.searchParams.get('src');
  const src = veiligSrc(ruweSrc);
  const terug = veiligPad(url.searchParams.get('terug') || '');
  const titel = String(url.searchParams.get('titel') || '').slice(0, 200) || (src ? naamUitSrc(src) : 'Bestand');
  if (!src) return foutPagina(h, res, { titel, terug, melding: 'Ongeldig bestandsadres: alleen bestanden uit de app zelf kunnen worden getoond.' }), true;
  const hier = `${pathname}${url.search}`;

  // ---- PDF: PDF.js tekent in de browser ----
  if (pathname === '/pdf') {
    const balk = bovenbalk({
      titel,
      terug,
      src,
      extra: `<span class="viewer-zoom"><button type="button" class="btn sm" data-pdf-zoom="-1" aria-label="Uitzoomen">−</button><span data-pdf-zoomwaarde>100%</span><button type="button" class="btn sm" data-pdf-zoom="1" aria-label="Inzoomen">+</button></span>
<button type="button" class="btn sm" data-pdf-print>${icoon('document')}<span class="hide-m">Afdrukken</span></button>
<a class="btn sm hide-m" href="${e(src)}" target="_blank" rel="noopener">Openen in nieuw venster</a>`,
    });
    return (
      h.stuurHtml(
        res,
        200,
        viewerPagina({
          titel,
          klasse: 'viewer-pdf',
          balk,
          inhoud: `<div class="pdf-vlak" data-pdf-src="${e(src)}" data-pdf-download="${e(metDownload(src))}"><div class="pdf-laden">PDF laden…</div></div>
<div class="pdf-paginas" data-pdf-aantal hidden></div>`,
          scripts: `\n<script type="module" src="/pdfjs/pdfview.mjs?v=${APP_VERSIE}"></script>`,
        })
      ),
      true
    );
  }

  // ---- Afbeelding ----
  if (pathname === '/afbeelding') {
    return (
      h.stuurHtml(
        res,
        200,
        viewerPagina({
          titel,
          klasse: 'viewer-afb',
          balk: bovenbalk({ titel, terug, src }),
          inhoud: `<div class="afb-vlak"><img src="${e(src)}" alt="${e(titel)}" data-afb-zoom></div>`,
        })
      ),
      true
    );
  }

  // ---- Server-side viewers: bestand lezen via de bron (met rechten) ----
  let bron;
  try {
    // Voor een mailbijlage is de bron de bijlage zelf (src = de mail, n = het deel).
    bron = await leesBron(pathname === '/mail/bijlage' ? hier : src, gebruiker);
  } catch {
    bron = null;
  }
  if (!bron || !bron.data) return foutPagina(h, res, { titel, terug, src, melding: 'Bestand niet gevonden of je hebt er geen toegang toe.', status: 404 }), true;

  // ---- Mailbijlage serveren ----
  if (pathname === '/mail/bijlage') {
    const type = inhoudType(bron.data);
    const download = url.searchParams.get('download') === '1' || !type;
    res.writeHead(200, {
      'Content-Type': type || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${String(bron.naam || 'bijlage').replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(bron.naam || 'bijlage')}`,
    });
    res.end(bron.data);
    return true;
  }

  // ---- HTML van een mail, voor het afgeschermde iframe ----
  if (pathname === '/mail/inhoud') {
    let html;
    try {
      html = mailHtmlVoorIframe(leesEml(bron.data));
    } catch {
      html = '<p>Deze mail kan niet getoond worden.</p>';
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
      // Geen scripts, geen externe plaatjes of verbindingen.
      'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox allow-popups allow-popups-to-escape-sandbox",
    });
    res.end(html);
    return true;
  }

  const naam = bron.naam || titel;
  try {
    if (pathname === '/excel') {
      const csv = /\.csv$/i.test(naam) || bron.type === 'text/csv';
      const r = csv ? csvNaarHtml(bron.data) : excelNaarHtml(bron.data, { blad: url.searchParams.get('blad') });
      const tabs = r.tabs.length > 1
        ? `<nav class="xls-tabs">${r.tabs
            .map((t, i) => {
              const p = new URLSearchParams(url.searchParams);
              p.set('blad', String(i));
              return `<a href="/excel?${e(p.toString())}"${i === r.actief ? ' class="actief" aria-current="page"' : ''}>${e(t)}</a>`;
            })
            .join('')}</nav>`
        : '';
      const melding = r.afgekapt ? '<div class="viewer-melding">Alleen de eerste 2000 rijen en 80 kolommen worden getoond. Download het bestand voor alles.</div>' : '';
      const notitie = csv ? '' : '<div class="viewer-notitie">Waarden zoals Excel ze het laatst heeft berekend; formules worden hier niet opnieuw uitgerekend.</div>';
      return h.stuurHtml(res, 200, viewerPagina({ titel, klasse: 'viewer-excel', balk: bovenbalk({ titel, terug, src }), inhoud: `${tabs}${melding}${r.html}${notitie}` })), true;
    }
    if (pathname === '/word') {
      return h.stuurHtml(res, 200, viewerPagina({ titel, klasse: 'viewer-word', balk: bovenbalk({ titel, terug, src }), inhoud: docxNaarHtml(bron.data) })), true;
    }
    if (pathname === '/mail') {
      const mail = leesEml(bron.data);
      const k = mail.koppen;
      const kop = `<div class="mail-kop">
  <h1>${e(k.onderwerp || '(geen onderwerp)')}</h1>
  <dl>
    <dt>Van</dt><dd>${e(k.van || '—')}</dd>
    ${k.aan ? `<dt>Aan</dt><dd>${e(k.aan)}</dd>` : ''}
    ${k.cc ? `<dt>Cc</dt><dd>${e(k.cc)}</dd>` : ''}
    ${k.datum ? `<dt>Datum</dt><dd>${e(mailDatum(k.datum))}</dd>` : ''}
  </dl>
</div>`;
      const bijlagen = mail.bijlagen.length
        ? `<div class="mail-bijlagen">${mail.bijlagen
            .map((b) => {
              const bSrc = `/mail/bijlage?${new URLSearchParams({ src, n: String(b.index) }).toString()}`;
              const v = viewerVoorBijlage(b);
              const href = v ? viewerUrl(v, bSrc, { terug: hier, titel: b.naam }) : metDownload(bSrc);
              return `<a class="mail-bijlage" href="${e(href)}"${v ? '' : ' download'}>${icoon(v ? 'document' : 'download')}<span><b>${e(b.naam)}</b><small>${e(grootte(b.grootte))}</small></span></a>`;
            })
            .join('')}</div>`
        : '';
      const romp = mail.html
        ? `<iframe class="mail-frame" src="/mail/inhoud?${e(new URLSearchParams({ src }).toString())}" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="Inhoud van de e-mail"></iframe>`
        : `<pre class="mail-tekst">${e(mail.tekst || '(geen tekst)')}</pre>`;
      return h.stuurHtml(res, 200, viewerPagina({ titel: k.onderwerp || titel, klasse: 'viewer-mail', balk: bovenbalk({ titel: k.onderwerp || titel, terug, src }), inhoud: `${kop}${bijlagen}${romp}` })), true;
    }
  } catch (fout) {
    return foutPagina(h, res, { titel, terug, src, melding: `Dit bestand kan hier niet getoond worden. ${fout?.message || ''}`.trim() }), true;
  }
  return false;
}
