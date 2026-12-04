// PDF-viewer (/pdf): tekent elke pagina met PDF.js op een eigen <canvas>.
// PDF.js staat in /pdfjs/ (versie 4.10.38); er wordt niets van internet
// geladen. Het inlezen gebeurt in een aparte worker, zodat de pagina niet
// bevriest. Zo zie je ook op iPhone en iPad alle pagina's.
import * as pdfjsLib from '/pdfjs/pdf.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.mjs';

const vlak = document.querySelector('[data-pdf-src]');
const aantalEl = document.querySelector('[data-pdf-aantal]');
const zoomEl = document.querySelector('[data-pdf-zoomwaarde]');
const STAPPEN = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const MAX_BREEDTE = 1100;
const MAX_PIXELS = 16_000_000; // grens van canvas op iOS
let zoom = 1;
let pdf = null;
let ronde = 0;
let laatsteBreedte = 0;

function fout() {
  vlak.innerHTML = '';
  const div = document.createElement('div');
  div.className = 'viewer-fout';
  const b = document.createElement('b');
  b.textContent = 'De PDF kan hier niet getoond worden.';
  const p = document.createElement('p');
  const a = document.createElement('a');
  a.className = 'btn primary';
  a.href = vlak.dataset.pdfDownload;
  a.textContent = 'PDF zelf openen';
  p.appendChild(a);
  div.append(b, p);
  vlak.appendChild(div);
}

async function tekenAlles() {
  if (!pdf) return;
  const mijnRonde = ++ronde;
  const beschikbaar = Math.max(200, Math.min(vlak.clientWidth - 24, MAX_BREEDTE));
  laatsteBreedte = vlak.clientWidth;
  const dpr = window.devicePixelRatio || 1;
  const nieuw = document.createDocumentFragment();
  const taken = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const pagina = await pdf.getPage(i);
    if (mijnRonde !== ronde) return;
    const basis = pagina.getViewport({ scale: 1 });
    const schaal = (beschikbaar / basis.width) * zoom;
    const vp = pagina.getViewport({ scale: schaal });
    let scherp = dpr;
    if (vp.width * vp.height * scherp * scherp > MAX_PIXELS) scherp = Math.sqrt(MAX_PIXELS / (vp.width * vp.height));
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-pagina';
    canvas.width = Math.floor(vp.width * scherp);
    canvas.height = Math.floor(vp.height * scherp);
    canvas.style.width = `${Math.floor(vp.width)}px`;
    canvas.style.height = `${Math.floor(vp.height)}px`;
    canvas.dataset.pagina = String(i);
    canvas.setAttribute('aria-label', `Pagina ${i}`);
    nieuw.appendChild(canvas);
    taken.push({ pagina, vp, canvas, scherp });
  }
  if (mijnRonde !== ronde) return;
  vlak.innerHTML = '';
  vlak.appendChild(nieuw);
  for (const t of taken) {
    if (mijnRonde !== ronde) return;
    const ctx = t.canvas.getContext('2d');
    await t.pagina.render({ canvasContext: ctx, viewport: t.vp, transform: t.scherp !== 1 ? [t.scherp, 0, 0, t.scherp, 0, 0] : null }).promise;
  }
}

async function laad() {
  try {
    pdf = await pdfjsLib.getDocument({
      url: vlak.dataset.pdfSrc,
      withCredentials: true,
      isEvalSupported: false,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
    }).promise;
    aantalEl.textContent = pdf.numPages === 1 ? '1 pagina' : `${pdf.numPages} pagina's`;
    aantalEl.hidden = false;
    await tekenAlles();
  } catch (e) {
    console.warn('PDF laden mislukt', e);
    fout();
  }
}

// Zoomen: + en − van 0,5× tot 3×, alle pagina's opnieuw tekenen.
document.querySelectorAll('[data-pdf-zoom]').forEach((knop) =>
  knop.addEventListener('click', () => {
    const richting = Number(knop.dataset.pdfZoom);
    let i = STAPPEN.findIndex((s) => s >= zoom - 0.001);
    if (i < 0) i = STAPPEN.length - 1;
    i = Math.min(STAPPEN.length - 1, Math.max(0, i + richting));
    zoom = STAPPEN[i];
    if (zoomEl) zoomEl.textContent = `${Math.round(zoom * 100)}%`;
    tekenAlles();
  })
);

// Draaien of andere venstergrootte: na 250 ms opnieuw tekenen.
let wacht = null;
window.addEventListener('resize', () => {
  clearTimeout(wacht);
  wacht = setTimeout(() => {
    if (Math.abs(vlak.clientWidth - laatsteBreedte) > 4) tekenAlles();
  }, 250);
});

// Afdrukken: de getekende pagina's, zonder de bovenbalk.
document.querySelector('[data-pdf-print]')?.addEventListener('click', () => window.print());

laad();
