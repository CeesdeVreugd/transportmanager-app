// Ritregistratie (vanaf V14)
//
// Werkwijze
//  1. Nieuwe rit – de directie (module "ritbeheer") maakt een rit aan: er komt
//     direct een ritnummer. Per rit kies je vast bedrag of regie (uurtarief,
//     eventueel plus km-tarief); dat bepaalt straks de factuurregels.
//  2. Rijden – de chauffeur kiest in de Ritregistratie de rit en start (begin-
//     plaats + km). Tijden, stops en km worden op de rit vastgelegd (een
//     opdracht met rit_id binnen zijn werkdag). Een rit mag over meerdere
//     dagen en chauffeurs lopen: "Stoppen voor vandaag" laat de rit open.
//  3. Documenten – CMR, pakbonnen en douanepapieren worden met de telefoon
//     gefotografeerd; alle pagina's samen worden één PDF op de rit.
//  4. Kosten – tol, veerboot, overnachting e.d. worden op de rit geboekt
//     (met foto van de bon). Alleen voor de nacalculatie, niet op de factuur.
//  5. Afronden en klaarzetten – de rit wordt afgerond en klaargezet voor
//     facturatie (factuur_status 'vrijgegeven'); daarna pakt de facturatie
//     hem op zoals elke andere rit.
import fs from 'node:fs';
import path from 'node:path';
import db, { nieuweId, volgendRitnummer } from './db.js';
import { escapeHtml as e, icoon } from './render.js';
import { kan, LEZEN, BEWERKEN, BEHEER } from './rechten.js';
import { logActie } from './inloggen.js';
import { leesMultipart } from './multipart.js';
import { bestandTypeUitInhoud, documentTypeUitInhoud, slaBestandOp, bestandPad, bestandBestaat, verwijderBestand, UPLOAD_FOUT, DOCUMENT_FOUT } from './opslag.js';
import { registreerBron, viewerVoorNaam, viewerAttr } from './viewers.js';
import { huidigeDatum } from './tijd.js';

// Plaats uit een adres (V77): "Industrieweg 5, 5000 AB Tilburg" → "Tilburg".
// Slaat postcodes (NL, BE/DE, Ierland, UK) en een land achteraan over.
const LANDEN = /^(nederland|the netherlands|netherlands|belgi[eë]|belgium|duitsland|germany|deutschland|frankrijk|france|ierland|ireland|engeland|england|uk|united kingdom|verenigd koninkrijk|nl|be|de|fr|ie|gb)$/i;
function plaatsKort(adres) {
  const delen = String(adres || '').split(/[,\n]/).map((d) => d.trim()).filter(Boolean);
  for (let i = delen.length - 1; i >= 0; i--) {
    let d = delen[i];
    if (LANDEN.test(d) || /^(co\.?|county)\s/i.test(d)) continue; // land of Iers graafschap overslaan
    d = d
      .replace(/^\d{4}\s?[A-Z]{2}\s+/i, '') // NL
      .replace(/^[A-Z]?-?\d{4,5}\s+/i, '') // BE/DE/FR
      .replace(/^[A-Z]\d{2}\s?[A-Z0-9]{4}\s*/i, '') // Ierland (Eircode)
      .replace(/^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\s*/i, '') // UK
      .trim();
    d = d.replace(/\s+[A-Z]\d{2}\s?[A-Z0-9]{4}$/i, '').replace(/\s+[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i, '').trim(); // postcode achteraan
    if (d && /[a-z]/i.test(d) && !/^\d/.test(d)) return d;
  }
  return delen[0] || '';
}
// Tekst voor de zendingkeuze bij documenten (V77): klant, van → naar, pallets, referentie.
function zendingKeuzeTekst(z, i) {
  const van = plaatsKort(z.laad_adres);
  const naar = plaatsKort(z.los_adres);
  const route = van || naar ? `${van || '?'} → ${naar || '?'}` : '';
  const extra = [route, z.pallets ? `${z.pallets} pl.` : '', z.referentie ? `ref. ${z.referentie}` : '', z.omschrijving || ''].filter(Boolean).join(' · ');
  return `${i + 1}. ${z.klant_naam || 'Zending'}${extra ? ` — ${extra}` : ''}`.slice(0, 160);
}
import { euro } from './factuurdocument.js';

export const DOC_SOORTEN = [
  ['cmr', 'CMR'],
  ['pakbon', 'Pakbon'],
  ['douane', 'Douane'],
  ['overig', 'Overig'],
];
const DOC_LABEL = Object.fromEntries(DOC_SOORTEN);
export const KOSTEN_SOORTEN = [
  ['tol', 'Tol'],
  ['veerboot', 'Veerboot'],
  ['overnachting', 'Overnachting'],
  ['parkeren', 'Parkeren'],
  ['diesel', 'Diesel'],
  ['adblue', 'AdBlue'],
  ['maaltijd', 'Maaltijd / verblijf'],
  ['overig', 'Overig'],
];
export const KOSTEN_LABEL = Object.fromEntries(KOSTEN_SOORTEN);
// Regie (V113): welke kosten gaan mee op de factuur? Standaard alles behalve brandstof.
const NIET_DOORBELASTEN = ['diesel', 'adblue'];
export function kostDoorbelast(c) {
  return c.doorbelasten === null || c.doorbelasten === undefined ? !NIET_DOORBELASTEN.includes(c.soort) : !!Number(c.doorbelasten);
}
export function doorbelasteKosten(ritId) {
  return db.prepare('SELECT * FROM rit_kosten WHERE rit_id = ? ORDER BY datum, aangemaakt_op').all(ritId).filter(kostDoorbelast);
}
const STATUS_LABEL = { gepland: 'Nieuw', onderweg: 'Onderweg', afgerond: 'Afgerond', geannuleerd: 'Geannuleerd' };
const STATUS_BADGE = { gepland: 'b-blue', onderweg: 'badge-onderweg', afgerond: 'b-ok', geannuleerd: 'b-bad' };
const FACTUUR_LABEL = { open: 'Nog niet klaargezet', vrijgegeven: 'Klaar voor facturatie', gefactureerd: 'Gefactureerd' };

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
function getal(w) {
  // "1.250,50" → 1250.5 · "1250.5" → 1250.5 · "1.250" → 1250
  let s = String(w ?? '').trim().replace(/\s|€/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function datumNl(iso) {
  if (!iso) return '';
  const [j, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}-${m}-${j}`;
}
function urenTekst(u) {
  const m = Math.round((u || 0) * 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} u`;
}
const kmTekst = (km) => `${Math.round(km || 0).toLocaleString('nl-NL')} km`;

// ---------------------------------------------------------------- rechten
const magBeheren = (g, niveau = BEWERKEN) => kan(g, 'ritbeheer', niveau);
const magKantoorZien = (g) => kan(g, 'ritbeheer', LEZEN) || kan(g, 'planning', LEZEN) || kan(g, 'facturatie', LEZEN);
const magKlaarzetten = (g) => kan(g, 'ritbeheer', BEWERKEN) || kan(g, 'planning', BEWERKEN) || kan(g, 'facturatie', BEWERKEN);
const magPrijsZien = (g) => kan(g, 'ritbeheer', LEZEN) || kan(g, 'facturatie', LEZEN) || kan(g, 'overzichten', LEZEN);

function heeftDeelOpRit(gebruikerId, ritId) {
  return !!db
    .prepare('SELECT 1 FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.rit_id = ? AND w.chauffeur_id = ? LIMIT 1')
    .get(ritId, gebruikerId);
}
function magRitZien(g, rit) {
  if (!rit) return false;
  if (magKantoorZien(g)) return true;
  if (!kan(g, 'mijnwerk', LEZEN)) return false;
  if (heeftDeelOpRit(g.id, rit.id)) return true;
  return ['gepland', 'onderweg'].includes(rit.status) && (!rit.chauffeur_id || rit.chauffeur_id === g.id);
}
// Documenten en kosten toevoegen: tot de rit gefactureerd is.
function magRitAanvullen(g, rit) {
  if (!rit || rit.factuur_id || rit.status === 'geannuleerd') return false;
  if (magBeheren(g)) return true;
  return kan(g, 'mijnwerk', BEWERKEN) && magRitZien(g, rit);
}

// Kosten (nacalculatie) mogen worden aangepast zolang de rit niet op een
// definitieve factuur staat (geen factuur, of alleen een concept). (V112)
function magKostenAanpassen(g, rit) {
  if (!rit || rit.status === 'geannuleerd') return false;
  if (rit.factuur_id && db.prepare('SELECT nummer FROM facturen WHERE id = ?').get(rit.factuur_id)?.nummer) return false;
  if (magBeheren(g)) return true;
  return kan(g, 'mijnwerk', BEWERKEN) && magRitZien(g, rit);
}

// Staat de rit op een conceptfactuur? Dan de regels van deze rit daarin opnieuw opbouwen (kosten erbij/eraf).
async function werkConceptBij(rit, h) {
  if (!rit.factuur_id || rit.prijs_type !== 'regie') return;
  const { vernieuwRitInConcept } = await import('./facturatie.js');
  vernieuwRitInConcept(rit.id, h);
}

// ---------------------------------------------------------------- data
export function haalRit(id) {
  return db
    .prepare(
      `SELECT r.*, k.naam AS klant_naam, g.naam AS chauffeur_naam, v.kenteken, f.nummer AS factuur_nummer, a.naam AS aangemaakt_door_naam
       FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id LEFT JOIN gebruikers g ON g.id = r.chauffeur_id
       LEFT JOIN voertuigen v ON v.id = r.voertuig_id LEFT JOIN facturen f ON f.id = r.factuur_id
       LEFT JOIN gebruikers a ON a.id = r.aangemaakt_door
       WHERE r.id = ? AND r.soort = 'registratie'`
    )
    .get(String(id || ''));
}
function documentenVan(ritId) {
  return db
    .prepare('SELECT d.*, g.naam AS door_naam FROM rit_documenten d LEFT JOIN gebruikers g ON g.id = d.geupload_door WHERE d.rit_id = ? ORDER BY d.aangemaakt_op')
    .all(ritId);
}
function kostenVan(ritId) {
  return db
    .prepare('SELECT c.*, g.naam AS door_naam FROM rit_kosten c LEFT JOIN gebruikers g ON g.id = c.geboekt_door WHERE c.rit_id = ? ORDER BY c.datum, c.aangemaakt_op')
    .all(ritId);
}

export const REGIE_SOORTEN = [
  ['uur', 'Per uur'],
  ['uur_km', 'Per uur + km'],
  ['km', 'Per km'],
  ['pallet', 'Per pallet'],
];
export const regieSoort = (rit) => (REGIE_SOORTEN.some(([k]) => k === rit.regie_soort) ? rit.regie_soort : Number(rit.km_tarief) > 0 ? 'uur_km' : 'uur');
const telUren = (soort) => soort === 'uur' || soort === 'uur_km';
const telKm = (soort) => soort === 'km' || soort === 'uur_km';

/**
 * Opbrengst van een rit. Vast: het vaste bedrag. Regie: per uur (uren ×
 * uurtarief), per uur + km, per km (km × km-tarief) of per pallet (aantal
 * pallets × pallettarief). Uren en km per gereden dag op centen afgerond,
 * net als op de factuur.
 */
export function ritOpbrengst(rit, segmenten) {
  const uren = segmenten.reduce((s, x) => s + r2(x.uren), 0);
  const km = segmenten.reduce((s, x) => s + r2(x.km), 0);
  if (rit.prijs_type === 'groupage') return { bedrag: zendingenTotaal(rit.id), uren, km };
  if (rit.prijs_type !== 'regie') return { bedrag: r2(rit.klantprijs), uren, km };
  const soort = regieSoort(rit);
  const kosten = r2(doorbelasteKosten(rit.id).reduce((s, c) => s + (Number(c.bedrag) || 0), 0));
  if (soort === 'pallet') return { bedrag: r2(r2(rit.aantal_pallets) * (Number(rit.pallet_tarief) || 0) + kosten), uren, km };
  let bedrag = kosten;
  for (const x of segmenten) {
    if (telUren(soort)) bedrag += r2(r2(x.uren) * (Number(rit.uurtarief) || 0));
    if (telKm(soort)) bedrag += r2(r2(x.km) * (Number(rit.km_tarief) || 0));
  }
  return { bedrag: r2(bedrag), uren, km };
}
// ---- Groupage: zendingen ----
export function zendingenVan(ritId) {
  return db
    .prepare(
      `SELECT z.*, k.naam AS klant_naam, f.nummer AS factuur_nummer FROM rit_zendingen z LEFT JOIN klanten k ON k.id = z.klant_id
       LEFT JOIN facturen f ON f.id = z.factuur_id WHERE z.rit_id = ? ORDER BY z.volgorde, z.aangemaakt_op`
    )
    .all(ritId);
}
export function zendingenTotaal(ritId) {
  return r2(db.prepare('SELECT COALESCE(SUM(prijs), 0) AS s FROM rit_zendingen WHERE rit_id = ?').get(ritId).s);
}
/** Wat ontbreekt er nog om deze rit te kunnen factureren? */
export function prijsOntbreekt(rit) {
  if (rit.prijs_type === 'groupage') {
    const z = zendingenVan(rit.id);
    if (!z.length) return 'Voeg eerst de zendingen toe.';
    const zonder = z.filter((x) => !x.klant_id || !(x.prijs > 0)).length;
    return zonder ? `${zonder} ${zonder === 1 ? 'zending heeft' : 'zendingen hebben'} nog geen klant of prijs.` : '';
  }
  if (rit.prijs_type !== 'regie') return rit.klantprijs > 0 ? '' : 'Vul eerst het vaste bedrag in (Wijzigen).';
  const soort = regieSoort(rit);
  if (telUren(soort) && !(rit.uurtarief > 0)) return 'Vul eerst het uurtarief in (Wijzigen).';
  if (telKm(soort) && !(rit.km_tarief > 0)) return 'Vul eerst het km-tarief in (Wijzigen).';
  if (soort === 'pallet' && !(rit.pallet_tarief > 0)) return 'Vul eerst de prijs per pallet in (Wijzigen).';
  if (soort === 'pallet' && !(rit.aantal_pallets > 0)) return 'Vul eerst het aantal pallets in.';
  return '';
}

// ---------------------------------------------------------------- PDF van foto's
// Haalt breedte, hoogte en kleurkanalen uit een JPEG (SOF-marker).
function jpegInfo(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), comps: buf[i + 9] };
    }
    i += 2 + len;
  }
  return null;
}
/** Eén PDF met per foto een A4-pagina (staand of liggend, foto passend gemaakt). */
export function pdfVanJpegs(jpegs) {
  const delen = [];
  let offset = 0;
  const offsets = [];
  const schrijf = (b) => {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1');
    delen.push(buf);
    offset += buf.length;
  };
  const object = (nr, inhoud) => {
    offsets[nr] = offset;
    schrijf(`${nr} 0 obj\n`);
    for (const d of [].concat(inhoud)) schrijf(d);
    schrijf('\nendobj\n');
  };
  schrijf('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const paginaNrs = [];
  let nr = 3;
  const items = [];
  for (const jpg of jpegs) {
    const info = jpegInfo(jpg);
    if (!info || !info.w || !info.h) continue;
    const liggend = info.w > info.h;
    const pw = liggend ? 842 : 595;
    const ph = liggend ? 595 : 842;
    const marge = 14;
    const schaal = Math.min((pw - 2 * marge) / info.w, (ph - 2 * marge) / info.h);
    const w = info.w * schaal;
    const h = info.h * schaal;
    const x = (pw - w) / 2;
    const y = (ph - h) / 2;
    items.push({ jpg, info, pw, ph, w, h, x, y, pagina: nr, inhoud: nr + 1, beeld: nr + 2 });
    paginaNrs.push(nr);
    nr += 3;
  }
  if (!items.length) return null;
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${paginaNrs.map((n) => `${n} 0 R`).join(' ')}] /Count ${paginaNrs.length} >>`);
  for (const it of items) {
    object(it.pagina, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${it.pw} ${it.ph}] /Resources << /XObject << /Im0 ${it.beeld} 0 R >> >> /Contents ${it.inhoud} 0 R >>`);
    const stroom = `q ${it.w.toFixed(2)} 0 0 ${it.h.toFixed(2)} ${it.x.toFixed(2)} ${it.y.toFixed(2)} cm /Im0 Do Q`;
    object(it.inhoud, `<< /Length ${stroom.length} >>\nstream\n${stroom}\nendstream`);
    const kleur = it.info.comps === 1 ? '/DeviceGray' : it.info.comps === 4 ? '/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]' : '/DeviceRGB';
    object(it.beeld, [
      `<< /Type /XObject /Subtype /Image /Width ${it.info.w} /Height ${it.info.h} /ColorSpace ${kleur} /BitsPerComponent 8 /Filter /DCTDecode /Length ${it.jpg.length} >>\nstream\n`,
      it.jpg,
      '\nendstream',
    ]);
  }
  const xref = offset;
  let x = `xref\n0 ${nr}\n0000000000 65535 f \n`;
  for (let i = 1; i < nr; i++) x += `${String(offsets[i] || 0).padStart(10, '0')} 00000 n \n`;
  schrijf(x);
  schrijf(`trailer\n<< /Size ${nr} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return { pdf: Buffer.concat(delen), paginas: items.length };
}

// ---- Klaarzetten voor facturatie (rit en bij groupage ook alle zendingen) ----
function zendingOpFactuur(ritId) {
  return !!db.prepare('SELECT 1 FROM rit_zendingen WHERE rit_id = ? AND factuur_id IS NOT NULL LIMIT 1').get(ritId);
}
export function zetKlaar(ritId, aan) {
  if (aan) {
    db.prepare("UPDATE ritten SET factuur_status = 'vrijgegeven', vrijgegeven_op = datetime('now') WHERE id = ? AND status = 'afgerond' AND factuur_status = 'open' AND factuur_id IS NULL").run(ritId);
    db.prepare("UPDATE rit_zendingen SET factuur_status = 'vrijgegeven', vrijgegeven_op = datetime('now') WHERE rit_id = ? AND factuur_status = 'open' AND factuur_id IS NULL").run(ritId);
  } else {
    db.prepare("UPDATE ritten SET factuur_status = 'open', vrijgegeven_op = NULL WHERE id = ? AND factuur_status = 'vrijgegeven' AND factuur_id IS NULL").run(ritId);
    db.prepare("UPDATE rit_zendingen SET factuur_status = 'open', vrijgegeven_op = NULL WHERE rit_id = ? AND factuur_status = 'vrijgegeven' AND factuur_id IS NULL").run(ritId);
  }
}

// ---------------------------------------------------------------- weergave
function flash(url) {
  const ok = url.searchParams.get('ok');
  const fout = url.searchParams.get('fout');
  return `${ok ? `<div class="melding melding-succes">${e(ok)}</div>` : ''}${fout ? `<div class="melding melding-fout">${e(fout)}</div>` : ''}`;
}
function statusBadges(rit) {
  return `<span class="badge ${STATUS_BADGE[rit.status] || ''}">${e(STATUS_LABEL[rit.status] || rit.status)}</span>${
    rit.status === 'afgerond' || rit.factuur_status !== 'open'
      ? ` <span class="badge ${rit.factuur_status === 'gefactureerd' ? 'b-ok' : rit.factuur_status === 'vrijgegeven' ? 'b-warn' : ''}">${e(FACTUUR_LABEL[rit.factuur_status] || '')}${rit.factuur_nummer ? ` ${e(rit.factuur_nummer)}` : ''}</span>`
      : ''
  }`;
}
function prijsTekst(rit) {
  if (rit.prijs_type === 'groupage') {
    const n = db.prepare('SELECT COUNT(*) AS n FROM rit_zendingen WHERE rit_id = ?').get(rit.id).n;
    return `Groupage · ${n} ${n === 1 ? 'zending' : 'zendingen'} · ${euro(zendingenTotaal(rit.id))}`;
  }
  if (rit.prijs_type === 'regie') {
    const soort = regieSoort(rit);
    const delen = [];
    if (telUren(soort)) delen.push(`${euro(rit.uurtarief || 0)} per uur`);
    if (telKm(soort)) delen.push(`${euro(rit.km_tarief || 0)} per km`);
    if (soort === 'pallet') delen.push(`${euro(rit.pallet_tarief || 0)} per pallet`);
    return `Regie · ${delen.join(' + ')}`;
  }
  return `Vast bedrag · ${euro(rit.klantprijs || 0)}`;
}

// ---- Overzicht ----
const TABS = [
  ['open', 'Open'],
  ['afgerond', 'Afgerond'],
  ['klaar', 'Klaar voor factuur'],
  ['gefactureerd', 'Gefactureerd'],
  ['alle', 'Alle'],
];
function pagOverzicht(gebruiker, url) {
  const tab = TABS.some(([t]) => t === url.searchParams.get('tab')) ? url.searchParams.get('tab') : 'open';
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
  const waar = {
    open: "r.status IN ('gepland', 'onderweg')",
    afgerond: "r.status = 'afgerond' AND r.factuur_status = 'open'",
    klaar: "r.factuur_status = 'vrijgegeven'",
    gefactureerd: "r.factuur_status = 'gefactureerd'",
    alle: '1 = 1',
  }[tab];
  const params = [];
  let zoek = '';
  if (q) {
    zoek = ` AND (CAST(r.ritnummer AS TEXT) LIKE ? OR k.naam LIKE ? OR r.naam LIKE ? OR r.referentie LIKE ? OR r.ophaal_adres LIKE ? OR r.aflever_adres LIKE ?)`;
    for (let i = 0; i < 6; i++) params.push(`%${q}%`);
  }
  const lijst = db
    .prepare(
      `SELECT r.*, k.naam AS klant_naam,
         (SELECT COUNT(*) FROM rit_documenten d WHERE d.rit_id = r.id) AS docs,
         (SELECT COUNT(*) FROM opdrachten o WHERE o.rit_id = r.id AND o.status = 'bezig') AS bezig
       FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id
       WHERE r.soort = 'registratie' AND ${waar}${zoek}
       ORDER BY r.ritnummer DESC LIMIT 500`
    )
    .all(...params);
  const aantal = Object.fromEntries(
    db
      .prepare(
        `SELECT
          SUM(CASE WHEN status IN ('gepland','onderweg') THEN 1 ELSE 0 END) AS open,
          SUM(CASE WHEN status = 'afgerond' AND factuur_status = 'open' THEN 1 ELSE 0 END) AS afgerond,
          SUM(CASE WHEN factuur_status = 'vrijgegeven' THEN 1 ELSE 0 END) AS klaar
         FROM ritten WHERE soort = 'registratie'`
      )
      .all()
      .flatMap((r) => Object.entries(r))
  );
  const prijs = magPrijsZien(gebruiker);
  const knopKolom = magKlaarzetten(gebruiker) && (tab === 'afgerond' || tab === 'alle');
  return `<div class="pagehead"><div><h1>Ritten</h1><p>Alle geregistreerde ritten. Open ritten staan voor de chauffeurs klaar in de urenregistratie.</p></div>
  <div class="actions">${magBeheren(gebruiker) ? `<a class="btn primary" href="/rit/nieuw">${icoon('plus')}Nieuwe rit</a>` : ''}</div></div>
${flash(url)}
<nav class="tabs subtabs">${TABS.map(([t, l]) => `<a href="/rit?tab=${t}${q ? `&q=${encodeURIComponent(q)}` : ''}" class="${t === tab ? 'active' : ''}">${l}${aantal[t] ? `<span class="tab-aantal">${aantal[t]}</span>` : ''}</a>`).join('')}</nav>
<form method="get" action="/rit" class="card form filterbalk vrij"><input type="hidden" name="tab" value="${tab}">
  <div class="fgrid"><label class="f">Zoeken<input type="search" name="q" value="${e(q)}" placeholder="Ritnummer, klant, omschrijving of referentie"></label>
  <div style="display:flex;align-items:flex-end"><button class="btn">Zoek</button></div></div></form>
<div class="card flush">${
    lijst.length
      ? `<div class="tablewrap"><table class="table"><thead><tr><th>Rit</th><th>Start</th><th>Klant</th><th>Omschrijving</th><th>Soort</th>${prijs ? '<th class="num">Bedrag</th>' : ''}<th>Documenten</th><th>Status</th>${knopKolom ? '<th></th>' : ''}</tr></thead><tbody>${lijst
          .map(
            (r) => `<tr><td><a href="/rit/${e(r.id)}"><b>Rit ${e(String(r.ritnummer))}</b></a></td><td>${datumNl(r.datum)}</td><td>${e(r.klant_naam || (r.prijs_type === 'groupage' ? 'Groupage' : '—'))}</td>
          <td>${e(r.naam || [r.ophaal_adres, r.aflever_adres].filter(Boolean).join(' → ') || '')}${r.referentie ? ` <span class="muted small">ref. ${e(r.referentie)}</span>` : ''}</td>
          <td>${r.prijs_type === 'regie' ? 'Regie' : r.prijs_type === 'groupage' ? 'Groupage' : 'Vast'}</td>${prijs ? `<td class="num">${r.klantprijs ? euro(r.klantprijs) : '—'}</td>` : ''}
          <td>${r.docs ? `${r.docs}` : '<span class="muted">—</span>'}</td>
          <td>${r.bezig ? '<span class="badge badge-onderweg">Rijdt nu</span> ' : ''}${statusBadges(r)}</td>${
            knopKolom
              ? `<td>${
                  r.status === 'afgerond' && r.factuur_status === 'open' && !r.factuur_id
                    ? `<form method="post" action="/rit/${e(r.id)}/klaarzetten" class="inline-form"><input type="hidden" name="terug" value="lijst"><button class="btn primary sm">${icoon('check')}Klaarzetten voor facturatie</button></form>`
                    : ''
                }</td>`
              : ''
          }</tr>`
          )
          .join('')}</tbody></table></div>`
      : `<div class="empty">Geen ritten${q ? ' gevonden' : ' in deze lijst'}.</div>`
  }</div>`;
}

// ---- Formulier nieuwe rit / rit wijzigen ----
function ritFormulier({ rit = {}, fout = '', nieuw = true, startNa = false }) {
  const klanten = db.prepare("SELECT id, naam, gearchiveerd FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
  const tarieven = db.prepare("SELECT * FROM tariefafspraken WHERE actief = 1 AND COALESCE(werktype, '') != 'klant' ORDER BY naam").all();
  const type = ['regie', 'groupage'].includes(rit.prijs_type) ? rit.prijs_type : 'vast';
  const regieSoortForm = REGIE_SOORTEN.some(([k]) => k === rit.regie_soort) ? rit.regie_soort : rit.prijs_type === 'regie' ? regieSoort(rit) : 'uur';
  const opt = (lijst, waarde, label) => lijst.map((x) => `<option value="${e(x.id)}"${x.id === waarde ? ' selected' : ''}>${e(label(x))}</option>`).join('');
  const bedrag = (n) => (n === null || n === undefined || n === '' ? '' : String(n).replace('.', ','));
  return `<form method="post" action="${nieuw ? '/rit/nieuw' : `/rit/${e(rit.id)}/bewerken`}" class="card form vrij ritformulier" data-prijskeuze>
  ${fout ? `<div class="melding melding-fout">${e(fout)}</div>` : ''}
  ${startNa ? '<input type="hidden" name="start_na" value="1">' : ''}

  <fieldset class="prijskeuze">
    <legend>1. Soort rit</legend>
    <div class="keuze-3">
      <label class="keuzeknop"><input type="radio" name="prijs_type" value="vast"${type === 'vast' ? ' checked' : ''}><span><b>Vast bedrag</b><small>Eén klant, één vaste prijs voor de hele rit</small></span></label>
      <label class="keuzeknop"><input type="radio" name="prijs_type" value="regie"${type === 'regie' ? ' checked' : ''}><span><b>Regie</b><small>Eén klant; per uur, per uur + km, per km of per pallet</small></span></label>
      <label class="keuzeknop"><input type="radio" name="prijs_type" value="groupage"${type === 'groupage' ? ' checked' : ''}><span><b>Groupage</b><small>Meerdere zendingen, elk met eigen klant en vaste prijs</small></span></label>
    </div>
  </fieldset>

  <fieldset class="prijskeuze">
    <legend>2. Gegevens</legend>
    <div class="fgrid">
      <label class="f breed" data-alleen="vast regie">Klant
        <select name="klant_id" required data-tarief-klant><option value="">— Kies klant —</option>${opt(klanten.filter((k) => !k.gearchiveerd || k.id === rit.klant_id), rit.klant_id, (k) => k.naam)}</select>
      </label>
      <label class="f breed">Omschrijving (bijv. lading of route)
        <input type="text" name="naam" value="${e(rit.naam || '')}" maxlength="200" placeholder="Bijv. 33 pallets Rotterdam – Milaan">
      </label>
      <label class="f">Van<input type="text" name="ophaal_adres" value="${e(rit.ophaal_adres || '')}" maxlength="200" placeholder="Laadadres of plaats" data-adres-zoek="regel"></label>
      <label class="f">Naar<input type="text" name="aflever_adres" value="${e(rit.aflever_adres || '')}" maxlength="200" placeholder="Losadres of plaats" data-adres-zoek="regel"></label>
      <label class="f" data-alleen="vast regie">Referentie klant (opdrachtnummer)<input type="text" name="referentie" value="${e(rit.referentie || '')}" maxlength="100"></label>
      <label class="f">Startdatum<input type="date" name="datum" value="${e(rit.datum || huidigeDatum())}" required></label>
      <label class="f breed">Instructies voor de chauffeur (optioneel)
        <textarea name="opmerkingen" rows="2" maxlength="2000">${e(rit.opmerkingen || '')}</textarea>
      </label>
    </div>
  </fieldset>

  <fieldset class="prijskeuze" data-alleen="vast regie">
    <legend>3. Prijs</legend>
    <div class="fgrid">
      <label class="f breed tarief-keuze">Tariefafspraak (optioneel, vult de prijs in)
        <select name="tariefafspraak_id" data-tarief-voor-klant data-tarief-optioneel data-tarief-vult-rit>
          <option value="">— Zelf invullen —</option>${tarieven
            .map(
              (t) =>
                `<option value="${e(t.id)}" data-klant="${e(t.klant_id || '')}" data-werktype="${e(t.werktype || '')}" data-type="${e(t.type)}" data-vast="${t.tarief_vast ?? ''}" data-uur="${t.tarief_per_uur ?? ''}" data-km="${t.tarief_per_km ?? ''}" data-pallet="${t.tarief_per_pallet ?? ''}"${rit.tariefafspraak_id === t.id ? ' selected' : ''}>${e(t.naam)}</option>`
            )
            .join('')}
        </select>
        <span class="muted small" data-tarief-geen hidden>Geen tariefafspraak voor deze klant (Relaties → Tarieven).</span>
      </label>
    </div>
    <div class="fgrid" data-alleen="vast">
      <label class="f">Bedrag excl. btw (€)<input type="text" inputmode="decimal" name="klantprijs" value="${type === 'vast' ? bedrag(rit.klantprijs) : ''}" placeholder="0,00"></label>
    </div>
    <div class="scan-soorten" role="radiogroup" aria-label="Soort regie" data-alleen="regie">
      ${REGIE_SOORTEN.map(([k, l]) => `<label class="chipkeuze"><input type="radio" name="regie_soort" value="${k}"${regieSoortForm === k ? ' checked' : ''}><span>${l}</span></label>`).join('')}
    </div>
    <div class="fgrid" data-alleen="regie">
      <label class="f" data-alleen="regie-uur regie-uur_km">Prijs per uur (€)<input type="text" inputmode="decimal" name="uurtarief" value="${bedrag(rit.uurtarief)}" placeholder="Leeg = tarief van de klant"></label>
      <label class="f" data-alleen="regie-uur_km regie-km">Prijs per km (€)<input type="text" inputmode="decimal" name="km_tarief" value="${bedrag(rit.km_tarief)}" placeholder="Leeg = tarief van de klant"></label>
      <label class="f" data-alleen="regie-pallet">Prijs per pallet (€)<input type="text" inputmode="decimal" name="pallet_tarief" value="${bedrag(rit.pallet_tarief)}" placeholder="Leeg = tarief van de klant"></label>
      <label class="f" data-alleen="regie-pallet">Aantal pallets (kan ook later)<input type="text" inputmode="decimal" name="aantal_pallets" value="${bedrag(rit.aantal_pallets)}" placeholder="0"></label>
    </div>
  </fieldset>

  <fieldset class="prijskeuze" data-alleen="groupage">
    <legend>3. Zendingen</legend>
    <p class="muted small" style="margin:0">Na het aanmaken voeg je op de ritpagina de zendingen toe: per zending klant, referentie, laad- en losadres en de vaste prijs. Elke zending krijgt een eigen factuur.</p>
  </fieldset>

  <div class="knoppenrij"><button type="submit" class="btn primary">${nieuw ? (startNa ? 'Rit aanmaken en starten' : 'Rit aanmaken') : 'Opslaan'}</button>
  <a class="btn ghost" href="${nieuw ? (startNa ? '/chauffeur/uren' : '/rit') : `/rit/${e(rit.id)}`}">Annuleren</a></div>
</form>`;
}

function leesRitFormulier(v) {
  const prijs_type = ['regie', 'groupage'].includes(v.prijs_type) ? v.prijs_type : 'vast';
  const klant = prijs_type === 'groupage' ? { id: null } : db.prepare('SELECT * FROM klanten WHERE id = ?').get(String(v.klant_id || ''));
  if (!klant) return { fout: 'Kies een klant.' };
  const regie_soort = prijs_type === 'regie' ? (REGIE_SOORTEN.some(([k]) => k === v.regie_soort) ? v.regie_soort : 'uur') : null;
  let klantprijs = getal(v.klantprijs);
  let uurtarief = getal(v.uurtarief);
  let km_tarief = getal(v.km_tarief);
  let pallet_tarief = getal(v.pallet_tarief);
  const aantal_pallets = getal(v.aantal_pallets);
  // Gekozen tariefafspraak (V68) of, bij een leeg tarief, die van de klant.
  const gekozenTarief = klant.id && v.tariefafspraak_id
    ? db.prepare('SELECT * FROM tariefafspraken WHERE id = ? AND actief = 1 AND (klant_id IS NULL OR klant_id = ?)').get(String(v.tariefafspraak_id), klant.id)
    : null;
  const uitAfspraak = (kolom) =>
    (gekozenTarief && Number(gekozenTarief[kolom]) > 0 ? gekozenTarief[kolom] : null) ||
    (db.prepare(`SELECT ${kolom} AS t FROM tariefafspraken WHERE klant_id = ? AND actief = 1 AND ${kolom} > 0 AND COALESCE(werktype, 'rit_regie') = ? ORDER BY aangemaakt_op LIMIT 1`).get(klant.id, prijs_type === 'vast' ? 'rit_vast' : 'rit_regie') || {}).t || null;
  if (prijs_type === 'vast' && !(klantprijs > 0) && gekozenTarief && Number(gekozenTarief.tarief_vast) > 0) klantprijs = Number(gekozenTarief.tarief_vast);
  if (prijs_type === 'vast' && !(klantprijs > 0)) return { fout: 'Vul het vaste bedrag in.' };
  if (regie_soort === 'uur' || regie_soort === 'uur_km') {
    if (!(uurtarief > 0)) uurtarief = uitAfspraak('tarief_per_uur');
    if (!uurtarief) return { fout: 'Vul de prijs per uur in (deze klant heeft geen tariefafspraak per uur).' };
  }
  if (regie_soort === 'uur_km' || regie_soort === 'km') {
    if (!(km_tarief > 0)) km_tarief = uitAfspraak('tarief_per_km');
    if (!km_tarief) return { fout: 'Vul de prijs per km in (deze klant heeft geen tariefafspraak per km).' };
  }
  if (regie_soort === 'pallet') {
    if (!(pallet_tarief > 0)) pallet_tarief = uitAfspraak('tarief_per_pallet');
    if (!pallet_tarief) return { fout: 'Vul de prijs per pallet in (deze klant heeft geen tariefafspraak per pallet).' };
  }
  if ([klantprijs, uurtarief, km_tarief, pallet_tarief, aantal_pallets].some((n) => n !== null && (n < 0 || n > 1e7))) return { fout: 'Controleer de bedragen.' };
  const chauffeur = v.chauffeur_id ? db.prepare('SELECT id FROM gebruikers WHERE id = ?').get(String(v.chauffeur_id)) : null;
  const voertuig = v.voertuig_id ? db.prepare('SELECT id FROM voertuigen WHERE id = ?').get(String(v.voertuig_id)) : null;
  const tekst = (w, max) => String(w || '').trim().slice(0, max) || null;
  return {
    data: {
      klant_id: klant.id,
      naam: tekst(v.naam, 200),
      ophaal_adres: tekst(v.ophaal_adres, 200) || '',
      aflever_adres: tekst(v.aflever_adres, 200) || '',
      referentie: prijs_type === 'groupage' ? null : tekst(v.referentie, 100),
      datum: v.datum || huidigeDatum(),
      prijs_type,
      klantprijs: prijs_type === 'vast' ? r2(klantprijs) : null,
      regie_soort,
      uurtarief: regie_soort === 'uur' || regie_soort === 'uur_km' ? r2(uurtarief) : null,
      km_tarief: regie_soort === 'uur_km' || regie_soort === 'km' ? r2(km_tarief) : null,
      pallet_tarief: regie_soort === 'pallet' ? r2(pallet_tarief) : null,
      aantal_pallets: regie_soort === 'pallet' && aantal_pallets !== null ? r2(aantal_pallets) : null,
      chauffeur_id: chauffeur ? chauffeur.id : null,
      voertuig_id: voertuig ? voertuig.id : null,
      opmerkingen: tekst(v.opmerkingen, 2000),
      tariefafspraak_id: prijs_type !== 'groupage' && gekozenTarief ? gekozenTarief.id : null,
    },
  };
}

// ---- Ritpagina ----
function pagRit(gebruiker, rit, url, h) {
  const segmenten = h.ritSegmenten(rit.id);
  const docs = documentenVan(rit.id);
  const kosten = kostenVan(rit.id);
  const aanvullen = magRitAanvullen(gebruiker, rit);
  const beheer = magBeheren(gebruiker);
  const prijs = magPrijsZien(gebruiker);
  const opbrengst = ritOpbrengst(rit, segmenten);
  const kostenTotaal = r2(kosten.reduce((s, c) => s + (Number(c.bedrag) || 0), 0));
  const lopend = segmenten.find((x) => x.status === 'bezig');
  // Onderweg met een andere chauffeur (V42): alleen die mag verder.
  const laatsteDeel = segmenten[segmenten.length - 1];
  const eigenaarId = rit.status === 'onderweg' ? rit.chauffeur_id || (laatsteDeel && laatsteDeel.chauffeur_id) || null : null;
  const eigenaarNaam = eigenaarId ? (db.prepare('SELECT naam FROM gebruikers WHERE id = ?').get(eigenaarId) || {}).naam || 'een andere chauffeur' : '';
  const kanStarten =
    kan(gebruiker, 'mijnwerk', BEWERKEN) && ['gepland', 'onderweg'].includes(rit.status) && !rit.factuur_id && (!rit.chauffeur_id || rit.chauffeur_id === gebruiker.id || magBeheren(gebruiker)) && !lopend && (!eigenaarId || eigenaarId === gebruiker.id);

  // Kop
  const acties = [
    kanStarten ? `<a class="btn primary" href="/chauffeur/uren?rit=${e(rit.id)}">${icoon('timer')}Rit starten</a>` : '',
    beheer && !rit.factuur_id ? `<a class="btn" href="/rit/${e(rit.id)}/bewerken">${icoon('edit')}Wijzigen</a>` : '',
  ].join('');
  // Status wijzigen (V42), bovenaan voor directie/planning.
  const statusKeuze =
    beheer && !rit.factuur_id
      ? `<form method="post" action="/rit/${e(rit.id)}/status" class="rit-status-form" data-geen-annuleer>
      <label class="sr-only" for="rit-status">Status</label>
      <select id="rit-status" name="status">${Object.entries(STATUS_LABEL)
        .map(([k, l]) => `<option value="${k}"${k === rit.status ? ' selected' : ''}>${e(l)}</option>`)
        .join('')}</select>
      <button class="btn sm">Status wijzigen</button>
      ${eigenaarId && !lopend ? `<button class="btn sm ghost" name="vrijgeven" value="1" data-confirm="Rit vrijgeven, zodat een andere chauffeur hem kan overnemen?">Vrijgeven voor andere chauffeur</button>` : ''}
    </form>`
      : '';
  const kop = `<div class="pagehead"><div><h1>Rit ${e(String(rit.ritnummer))}</h1><p>${e(rit.klant_naam || (rit.prijs_type === 'groupage' ? 'Groupage' : 'Geen klant'))}${rit.naam ? ` · ${e(rit.naam)}` : ''}</p><div class="ritbadges">${statusBadges(rit)}${lopend ? ` <span class="badge badge-onderweg">${e(lopend.chauffeur_naam || 'Chauffeur')} rijdt nu</span>` : eigenaarId ? ` <span class="badge">met ${e(eigenaarNaam)}</span>` : ''}</div>${statusKeuze}</div>
  ${acties ? `<div class="actions">${acties}</div>` : ''}</div>`;

  // Gegevens
  const gegevens = `<section class="card"><div class="card-head"><h2>Gegevens</h2>${magKantoorZien(gebruiker) ? '<a class="small" href="/rit">Alle ritten</a>' : ''}</div><dl class="kv">
    <dt>${rit.prijs_type === 'groupage' ? 'Soort' : 'Klant'}</dt><dd>${e(rit.prijs_type === 'groupage' ? 'Groupage' : rit.klant_naam || '—')}</dd>
    ${rit.ophaal_adres || rit.aflever_adres ? `<dt>Traject</dt><dd>${e([rit.ophaal_adres, rit.aflever_adres].filter(Boolean).join(' → '))}</dd>` : ''}
    ${rit.referentie ? `<dt>Referentie klant</dt><dd>${e(rit.referentie)}</dd>` : ''}
    <dt>Start</dt><dd>${datumNl(rit.datum)}</dd>
    ${prijs ? `<dt>Prijs</dt><dd>${e(prijsTekst(rit))}</dd>` : `<dt>Soort</dt><dd>${rit.prijs_type === 'regie' ? `Regie (${(REGIE_SOORTEN.find(([k]) => k === regieSoort(rit)) || [])[1].toLowerCase()})` : 'Vaste prijs'}</dd>`}
    ${rit.prijs_type === 'regie' && regieSoort(rit) === 'pallet' ? `<dt>Pallets</dt><dd>${rit.aantal_pallets ? String(r2(rit.aantal_pallets)).replace('.', ',') : '<span class="badge b-warn">nog invullen</span>'}</dd>` : ''}
    ${rit.chauffeur_naam ? `<dt>Chauffeur</dt><dd>${e(rit.chauffeur_naam)}</dd>` : ''}
    ${rit.kenteken ? `<dt>Voertuig</dt><dd>${e(rit.kenteken)}</dd>` : ''}
    ${rit.aangemaakt_door_naam ? `<dt>Aangemaakt door</dt><dd>${e(rit.aangemaakt_door_naam)}</dd>` : ''}
  </dl>${rit.opmerkingen ? `<div class="dagopmerking">${e(rit.opmerkingen)}</div>` : ''}</section>`;

  // Groupage: zendingen (elk met eigen klant, referentie, adressen en prijs).
  const zendingen = rit.prijs_type === 'groupage' ? zendingenVan(rit.id) : [];
  const zendingNaam = Object.fromEntries(zendingen.map((z, i) => [z.id, `${i + 1}. ${z.klant_naam || 'zending'}`]));
  const klantenLijst = rit.prijs_type === 'groupage' && beheer ? db.prepare("SELECT id, naam, gearchiveerd FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' AND gearchiveerd = 0 ORDER BY naam").all() : [];
  const zVelden = (z = {}) => `<div class="fgrid">
      <label class="f breed">Klant<select name="klant_id" required><option value="">— Kies klant —</option>${klantenLijst
        .map((k) => `<option value="${e(k.id)}"${k.id === z.klant_id ? ' selected' : ''}>${e(k.naam)}</option>`)
        .join('')}</select></label>
      <label class="f">Referentie klant<input type="text" name="referentie" maxlength="100" value="${e(z.referentie || '')}"></label>
      <label class="f">Vaste prijs excl. btw (€)<input type="text" inputmode="decimal" name="prijs" required value="${z.prijs != null ? String(z.prijs).replace('.', ',') : ''}" placeholder="0,00"></label>
      <label class="f">Laadadres<input type="text" name="laad_adres" maxlength="200" value="${e(z.laad_adres || '')}" data-adres-zoek="regel" placeholder="Zoek bedrijf of adres"></label>
      <label class="f">Losadres<input type="text" name="los_adres" maxlength="200" value="${e(z.los_adres || '')}" data-adres-zoek="regel" placeholder="Zoek bedrijf of adres"></label>
      <label class="f">Omschrijving (lading)<input type="text" name="omschrijving" maxlength="200" value="${e(z.omschrijving || '')}" placeholder="Bijv. 4 pallets machineonderdelen"></label>
      <label class="f">Pallets (optioneel)<input type="text" inputmode="decimal" name="pallets" value="${z.pallets != null ? String(z.pallets).replace('.', ',') : ''}"></label>
    </div>`;
  const zendingKaart =
    rit.prijs_type === 'groupage'
      ? `<section class="card" id="zendingen"><div class="card-head"><h2>Zendingen</h2><span class="muted small">${zendingen.length}${prijs ? ` · ${euro(zendingenTotaal(rit.id))}` : ''}</span></div>
    ${
      zendingen.length
        ? `<div class="zendinglijst">${zendingen
            .map((z, i) => {
              const docsZ = docs.filter((d) => d.zending_id === z.id).length;
              const wijzig = beheer && !z.factuur_id;
              return `<div class="zending">
          <div class="zending-kop"><span><b>${i + 1}. ${e(z.klant_naam || 'Geen klant')}</b>${z.referentie ? ` <span class="muted small">ref. ${e(z.referentie)}</span>` : ''}</span>
            <span>${prijs ? `<b>${euro(z.prijs || 0)}</b> ` : ''}${
              z.factuur_status === 'gefactureerd'
                ? `<span class="badge b-ok">Factuur ${e(z.factuur_nummer || 'concept')}</span>`
                : z.factuur_status === 'vrijgegeven'
                  ? '<span class="badge b-warn">Klaar voor factuur</span>'
                  : ''
            }</span></div>
          <div class="zending-route">${e(z.laad_adres || '—')} → ${e(z.los_adres || '—')}</div>
          <div class="zending-meta">${[z.omschrijving, z.pallets ? `${String(z.pallets).replace('.', ',')} pallets` : '', docsZ ? `${docsZ} document${docsZ === 1 ? '' : 'en'}` : ''].filter(Boolean).map(e).join(' · ')}</div>
          ${
            wijzig
              ? `<details class="uitklap licht"><summary>Wijzigen</summary>
            <form method="post" action="/rit/${e(rit.id)}/zending/${e(z.id)}" class="form vrij zendingform">${zVelden(z)}
              <div class="zending-acties"><button class="btn primary sm">Opslaan</button></div></form>
            <form method="post" action="/rit/${e(rit.id)}/zending/${e(z.id)}/verwijderen" style="margin-top:8px"><button class="btn sm ghost danger" data-confirm="Deze zending verwijderen?">Zending verwijderen</button></form>
          </details>`
              : ''
          }
        </div>`;
            })
            .join('')}</div>`
        : '<div class="empty small">Nog geen zendingen. Voeg hieronder de eerste zending toe.</div>'
    }
    ${
      beheer && rit.status !== 'geannuleerd'
        ? `<details class="uitklap licht"${zendingen.length ? '' : ' open'}><summary>Zending toevoegen</summary>
      <form method="post" action="/rit/${e(rit.id)}/zendingen" class="form vrij zendingform">${zVelden()}<button class="btn primary block">Zending toevoegen</button></form></details>`
        : ''
    }</section>`
      : '';

  // Pallets (regie per pallet): chauffeur of kantoor vult het aantal in.
  const palletKaart =
    rit.prijs_type === 'regie' && regieSoort(rit) === 'pallet'
      ? `<section class="card" id="pallets"><div class="card-head"><h2>Pallets</h2><span class="muted small">${rit.aantal_pallets ? `${String(r2(rit.aantal_pallets)).replace('.', ',')} pallets` : 'nog niet ingevuld'}</span></div>${
          aanvullen
            ? `<form method="post" action="/rit/${e(rit.id)}/pallets" class="form vrij palletform"><label>Aantal pallets<input type="number" name="aantal_pallets" min="0" step="1" inputmode="numeric" value="${rit.aantal_pallets ?? ''}" required></label><button class="btn primary">Opslaan</button></form>`
            : ''
        }</section>`
      : '';

  // Registratie
  // V46: kantoor komt altijd op Uren per chauffeur (met de naam bovenaan),
  // ook bij een eigen dag; een chauffeur zonder dat recht op zijn eigen dag.
  const dagLink = (x) =>
    kan(gebruiker, 'chauffeurs', LEZEN)
      ? `/planner/chauffeurs/${e(x.chauffeur_id)}/uren/${e(x.werkdag_id)}`
      : x.chauffeur_id === gebruiker.id
        ? `/chauffeur/uren/${e(x.werkdag_id)}`
        : '';
  const registratie = `<section class="card flush"><div class="card-head" style="padding:16px 18px 0"><h2>Registratie</h2><span class="muted small">${urenTekst(opbrengst.uren)} · ${kmTekst(opbrengst.km)}</span></div>${
    segmenten.length
      ? `<div class="tablewrap"><table class="table"><thead><tr><th>Datum</th><th>Chauffeur</th><th>Tijd</th><th>Traject</th><th class="num">Km</th><th class="num">Uren</th><th>Stops</th></tr></thead><tbody>${segmenten
          .map((x) => {
            const link = dagLink(x);
            return `<tr><td>${link ? `<a href="${link}">${datumNl(x.datum)}</a>` : datumNl(x.datum)}</td><td>${link ? `<a href="${link}">${e(x.chauffeur_naam || '')}</a>` : e(x.chauffeur_naam || '')}</td>
          <td>${e(x.start_tijd || '—')}–${x.status === 'bezig' ? '<span class="badge badge-onderweg">nu</span>' : e(x.eind_tijd === '00:00' && x.start_tijd !== '00:00' ? '24:00' : x.eind_tijd || '—')}</td>
          <td>${e([x.start_plaats, x.eind_plaats].filter(Boolean).join(' → ') || '—')}</td>
          <td class="num">${x.totalen.kmTotaal != null ? Math.round(x.km) : '—'}</td><td class="num">${urenTekst(x.uren)}</td><td>${x.dagregels.length}</td></tr>`;
          })
          .join('')}</tbody></table></div>`
      : '<div class="empty small">Er is nog niet op deze rit gereden.</div>'
  }</section>`;

  // Documenten
  const docLijst = docs.length
    ? `<div class="doclijst">${docs
        .map((d) => {
          const magWeg = aanvullen && (beheer || d.geupload_door === gebruiker.id);
          return `<div class="docitem">
        <a class="docitem-link" href="/rit/${e(rit.id)}/document/${e(d.id)}"${viewerAttr(viewerVoorNaam(d.bestand), `Rit ${rit.ritnummer} – ${DOC_LABEL[d.soort] || d.soort}${d.omschrijving ? ` – ${d.omschrijving}` : ''}`)}>
          <span class="docitem-ico">${icoon('document')}</span>
          <span class="docitem-tekst"><b>${e(DOC_LABEL[d.soort] || d.soort)}${
            d.zending_id && zendingNaam[d.zending_id] ? `<span class="muted"> · ${e(zendingNaam[d.zending_id])}</span>` : ''
          }${d.omschrijving ? `<span class="muted"> · ${e(d.omschrijving)}</span>` : ''}</b><small>${docSoortTekst(d)} · ${e(datumNl(d.aangemaakt_op))}${d.door_naam ? ` · ${e(d.door_naam)}` : ''}</small></span>
        </a>
        ${magWeg ? `<form method="post" action="/rit/${e(rit.id)}/document/${e(d.id)}/verwijderen"><button class="btn sm ghost danger" data-confirm="Dit document verwijderen?" title="Verwijderen" aria-label="Verwijderen">${icoon('trash')}</button></form>` : ''}
      </div>`;
        })
        .join('')}</div>`
    : '<div class="empty small">Nog geen documenten.</div>';
  const scanForm = aanvullen
    ? `<form method="post" action="/rit/${e(rit.id)}/documenten" enctype="multipart/form-data" class="form vrij scanform" data-scanform>
      <div class="scan-soorten" role="radiogroup" aria-label="Soort document">
        ${DOC_SOORTEN.map(([k, l], i) => `<label class="chipkeuze"><input type="radio" name="soort" value="${k}"${i === 0 ? ' checked' : ''}><span>${l}</span></label>`).join('')}
      </div>
      <div class="scan-knoppen">
        <label class="btn primary scan-knop">${icoon('camera')}Pagina fotograferen<input type="file" name="bestand" accept="image/*" capture="environment" data-scan-invoer hidden></label>
        <label class="btn scan-knop">${icoon('upload')}Bestand kiezen<input type="file" name="bestand" accept="image/*,application/pdf,.pdf,.xlsx,.xlsm,.xltx,.csv,.docx,.eml,message/rfc822,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.wordprocessingml.document" multiple data-scan-invoer hidden></label>
      </div>
      <div class="scan-paginas" data-scan-paginas hidden></div>
      ${
        zendingen.length
          ? `<label>Bij zending<select name="zending_id"><option value="">— Hele rit —</option>${zendingen
              .map((z, i) => `<option value="${e(z.id)}">${e(zendingKeuzeTekst(z, i))}</option>`)
              .join('')}</select></label>`
          : ''
      }
      <label>Omschrijving (optioneel)<input type="text" name="omschrijving" maxlength="120" placeholder="Bijv. CMR laadadres Tilburg"></label>
      <button type="submit" class="btn btn-start block" data-scan-opslaan>Document opslaan</button>
      <p class="muted small" style="margin:0">Fotografeer elke pagina; alle pagina's worden samen één PDF op deze rit. Je kunt ook een PDF, Excel, Word of e-mail (.eml) toevoegen.</p>
    </form>`
    : '';
  const documenten = `<section class="card" id="documenten"><div class="card-head"><h2>${icoon('document')}Documenten</h2><span class="muted small">${docs.length}</span></div>${docLijst}${scanForm}</section>`;

  // Kosten
  const kostenAanpassen = magKostenAanpassen(gebruiker, rit);
  const regie = rit.prijs_type === 'regie';
  const doorbelastVeld = (aan) =>
    regie ? `<label class="check breed"><input type="hidden" name="doorbelasten_veld" value="1"><input type="checkbox" name="doorbelasten" value="1"${aan ? ' checked' : ''} data-doorbelasten> Doorbelasten aan de klant (komt op de factuur, bedrag excl. btw)</label>` : '';
  const wijzigId = url.searchParams.get('kosten') || '';
  const kostenLijst = kosten.length
    ? `<div class="tablewrap"><table class="table"><thead><tr><th>Datum</th><th>Soort</th><th>Omschrijving</th><th class="num">Bedrag</th><th></th></tr></thead><tbody>${kosten
        .map((c) => {
          const magWeg = kostenAanpassen && (beheer || c.geboekt_door === gebruiker.id);
          if (magWeg && c.id === wijzigId)
            return `<tr><td colspan="5"><form method="post" action="/rit/${e(rit.id)}/kosten/${e(c.id)}" class="form vrij kostenform">
              <div class="fgrid">
                <label class="f">Soort<select name="soort">${KOSTEN_SOORTEN.map(([k, l]) => `<option value="${k}"${k === c.soort ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
                <label class="f">Bedrag (€)<input type="text" inputmode="decimal" name="bedrag" required value="${e(String(c.bedrag).replace('.', ','))}"></label>
                <label class="f">Datum<input type="date" name="datum" required value="${e(c.datum || '')}"></label>
                <label class="f breed">Omschrijving<input type="text" name="omschrijving" maxlength="200" value="${e(c.omschrijving || '')}"></label>
              </div>${doorbelastVeld(kostDoorbelast(c))}
              <div class="actions"><a class="btn ghost" href="/rit/${e(rit.id)}#kosten">Annuleren</a><button class="btn primary">Opslaan</button></div></form></td></tr>`;
          return `<tr><td>${datumNl(c.datum)}</td><td>${e(KOSTEN_LABEL[c.soort] || c.soort)}${regie && kostDoorbelast(c) ? ' <span class="badge b-blue">op factuur</span>' : ''}</td><td>${e(c.omschrijving || '')}${c.door_naam ? ` <span class="muted small">${e(c.door_naam)}</span>` : ''}</td>
        <td class="num">${euro(c.bedrag)}</td>
        <td class="nowrap kosten-acties">${c.bon_bestand ? `<a class="btn sm ghost" href="/rit/${e(rit.id)}/bon/${e(c.id)}"${viewerAttr(viewerVoorNaam(c.bon_bestand), `Rit ${rit.ritnummer} – bon ${KOSTEN_LABEL[c.soort] || c.soort}`)} title="Bon bekijken" aria-label="Bon bekijken">${icoon('document')}</a> ` : ''}${magWeg ? `<a class="btn sm ghost" href="/rit/${e(rit.id)}?kosten=${e(c.id)}#kosten" aria-label="Wijzigen" title="Wijzigen">${icoon('edit')}</a> ` : ''}${magWeg ? `<form method="post" action="/rit/${e(rit.id)}/kosten/${e(c.id)}/verwijderen" style="display:inline"><button class="btn sm ghost danger" data-confirm="Deze kostenpost verwijderen?" aria-label="Verwijderen">${icoon('trash')}</button></form>` : ''}</td></tr>`;
        })
        .join('')}</tbody><tfoot><tr><td colspan="3"><b>Totaal</b></td><td class="num"><b>${euro(kostenTotaal)}</b></td><td></td></tr></tfoot></table></div>`
    : '<div class="empty small">Nog geen kosten geboekt.</div>';
  const kostenForm = kostenAanpassen
    ? `<dialog class="kosten-dialoog" id="kosten-dialoog" aria-labelledby="kosten-dialoog-titel">
      <div class="kosten-dialoog-kop"><h2 id="kosten-dialoog-titel">Kosten boeken</h2><button type="button" class="btn sm ghost" data-dialoog-sluit aria-label="Sluiten">✕</button></div>
      <form method="post" action="/rit/${e(rit.id)}/kosten" enctype="multipart/form-data" class="form vrij kostenform" data-geen-annuleer>
        <div class="scan-soorten" role="radiogroup" aria-label="Soort kosten">
          ${KOSTEN_SOORTEN.map(([k, l], i) => `<label class="chipkeuze"><input type="radio" name="soort" value="${k}"${i === 0 ? ' checked' : ''}><span>${l}</span></label>`).join('')}
        </div>
        <div class="fgrid">
          <label class="f">Bedrag (€)<input type="text" inputmode="decimal" name="bedrag" required placeholder="0,00"></label>
          <label class="f">Datum<input type="date" name="datum" value="${huidigeDatum()}" required></label>
          <label class="f breed">Omschrijving (optioneel)<input type="text" name="omschrijving" maxlength="200" placeholder="Bijv. Brennerpas, veer Hoek van Holland"></label>
        </div>${doorbelastVeld(true)}
        <label class="btn scan-knop">${icoon('camera')}Foto van de bon<input type="file" name="bon" accept="image/*,application/pdf" capture="environment" hidden data-bon-invoer></label>
        <span class="muted small" data-bon-naam></span>
        <div class="kosten-dialoog-knoppen"><button type="button" class="btn" data-dialoog-sluit>Annuleren</button><button type="submit" class="btn primary">Kosten opslaan</button></div>
        <p class="muted small" style="margin:0">${regie ? 'Regierit: aangevinkte kosten komen (excl. btw) op de factuur. Diesel en AdBlue standaard niet.' : 'Alleen voor de nacalculatie; deze kosten komen niet op de factuur.'}</p>
      </form></dialog>`
    : '';
  // Altijd uitgeklapt, net als Registratie (V114).
  const kostenKaart = `<section class="card kosten-kaart" id="kosten"><div class="card-head"><h2>${icoon('euro')}Kosten</h2><span class="kosten-kopr"><span class="muted small">${kosten.length ? `${kosten.length} ${kosten.length === 1 ? 'post' : 'posten'} · ` : ''}${euro(kostenTotaal)}</span>${kostenAanpassen ? `<button type="button" class="btn primary kosten-plus" data-kosten-plus aria-label="Kosten boeken" title="Kosten boeken">${icoon('plus')}<span>Kosten</span></button>` : ''}</span></div>${kostenLijst}</section>${kostenForm}`;

  // Nacalculatie
  let nacalculatie = '';
  if (prijs) {
    const kp = h.kostprijzen();
    const eigen = r2(opbrengst.uren * kp.perUur + opbrengst.km * kp.perKm);
    const resultaat = r2(opbrengst.bedrag - kostenTotaal - eigen);
    const marge = opbrengst.bedrag ? Math.round((resultaat / opbrengst.bedrag) * 1000) / 10 : null;
    nacalculatie = `<section class="card"><div class="card-head"><h2>${icoon('nacalculatie')}Nacalculatie</h2></div>
    <div class="factuur-totalen">
      <div><span>Opbrengst${
        rit.prijs_type !== 'regie'
          ? ''
          : regieSoort(rit) === 'pallet'
            ? ` (${String(r2(rit.aantal_pallets || 0)).replace('.', ',')} pallets)`
            : ` (${[telUren(regieSoort(rit)) ? urenTekst(opbrengst.uren) : '', telKm(regieSoort(rit)) ? kmTekst(opbrengst.km) : ''].filter(Boolean).join(' + ')})`
      }</span><b>${euro(opbrengst.bedrag)}</b></div>
      <div><span>Kosten op de rit</span><b>− ${euro(kostenTotaal)}</b></div>
      <div><span>Eigen kosten (${urenTekst(opbrengst.uren)} × ${euro(kp.perUur)} + ${kmTekst(opbrengst.km)} × ${euro(kp.perKm)})</span><b>− ${euro(eigen)}</b></div>
      <div class="totaal"><span>Resultaat${marge !== null ? ` (${String(marge).replace('.', ',')}%)` : ''}</span><b class="${resultaat < 0 ? 'neg' : ''}">${euro(resultaat)}</b></div>
    </div>
    <p class="muted small" style="margin:8px 0 0">Eigen kosten per uur en per km komen uit Tarieven → kostprijs.</p></section>`;
  }

  // Afronden / klaarzetten
  const stappen = [];
  if (['gepland', 'onderweg'].includes(rit.status) && (beheer || (kan(gebruiker, 'mijnwerk', BEWERKEN) && magRitZien(gebruiker, rit)))) {
    if (lopend) {
      stappen.push(`<p class="muted" style="margin:0">Er wordt nog op deze rit gereden (${e(lopend.chauffeur_naam || 'chauffeur')} sinds ${e(lopend.start_tijd || '—')}). Stop of rond eerst af in de urenregistratie.</p>`);
    } else {
      stappen.push(`<form method="post" action="/rit/${e(rit.id)}/afronden" class="form vrij">
        ${magKlaarzetten(gebruiker) ? '<label class="vinkje"><input type="checkbox" name="klaarzetten" value="1" checked> Direct klaarzetten voor facturatie</label>' : ''}
        <button class="btn btn-start block" data-confirm="Rit ${e(String(rit.ritnummer))} afronden?">${icoon('check')}Rit afronden</button></form>`);
    }
  }
  // Afgerond of gefactureerd terwijl er nog iemand op "rijden" staat (bijv.
  // van vóór V41, toen twee chauffeurs tegelijk op een rit konden): directie
  // kan dat deel hier stoppen.
  if (lopend && !['gepland', 'onderweg'].includes(rit.status) && beheer) {
    stappen.unshift(`<div class="flash error" style="margin:0 0 10px">${e(lopend.chauffeur_naam || 'Een chauffeur')} staat nog op rijden op deze rit (sinds ${e(lopend.start_tijd || '—')}), terwijl de rit al ${rit.factuur_status === 'gefactureerd' || rit.factuur_id ? 'gefactureerd' : 'afgerond'} is.</div>
    <form method="post" action="/rit/${e(rit.id)}/deel-stoppen" class="form vrij">
      <input type="hidden" name="opdracht_id" value="${e(lopend.id)}">
      <label class="f">Eindtijd<input type="time" name="eind_tijd" required></label>
      <label class="f">Kilometerstand bij stoppen<input type="number" name="eind_km" min="${e(lopend.start_km ?? 0)}" inputmode="numeric" required></label>
      <button class="btn primary block">Rijden stoppen</button>
    </form>`);
  }
  if (rit.status === 'afgerond' && !rit.factuur_id && magKlaarzetten(gebruiker) && !lopend) {
    if (rit.factuur_status === 'open')
      stappen.push(`<form method="post" action="/rit/${e(rit.id)}/klaarzetten"><button class="btn primary block">${icoon('check')}Klaarzetten voor facturatie</button></form>`);
    if (rit.factuur_status === 'vrijgegeven' && kan(gebruiker, 'facturatie', BEWERKEN))
      stappen.push(`<form method="post" action="/facturatie/maken-rit"><input type="hidden" name="rit_id" value="${e(rit.id)}"><button class="btn primary block">${icoon('euro')}Factuur maken</button></form>`);
    if (rit.factuur_status === 'vrijgegeven')
      stappen.push(`<form method="post" action="/rit/${e(rit.id)}/terugzetten"><button class="btn block">Terug van facturatie</button></form>`);
    // Buiten de app om als gefactureerd gemarkeerd (V33): terugzetten kan.
    if (rit.factuur_status === 'gefactureerd' || db.prepare("SELECT 1 FROM rit_zendingen WHERE rit_id = ? AND factuur_status = 'gefactureerd' AND factuur_id IS NULL LIMIT 1").get(rit.id))
      stappen.push(`<form method="post" action="/rit/${e(rit.id)}/markering-terug"><button class="btn block" data-confirm="De markering 'gefactureerd' terugzetten? De rit komt weer bij Facturatie → Klaar om te factureren.">Markering gefactureerd terugzetten</button></form>`);
  }
  const zOpFactuur = zendingOpFactuur(rit.id);
  if (rit.status === 'afgerond' && !rit.factuur_id && !zOpFactuur && beheer)
    stappen.push(`<form method="post" action="/rit/${e(rit.id)}/heropenen"><button class="btn ghost block" data-confirm="Rit heropenen? Hij gaat dan ook terug van de facturatie.">Rit heropenen</button></form>`);
  if (rit.factuur_id && kan(gebruiker, 'facturatie', LEZEN)) stappen.push(`<a class="btn block" href="/facturatie/${e(rit.factuur_id)}">Factuur ${e(rit.factuur_nummer || '(concept)')} bekijken</a>`);
  if (!rit.factuur_id && !zOpFactuur && rit.status !== 'geannuleerd' && magBeheren(gebruiker, BEHEER) && !lopend)
    stappen.push(`<form method="post" action="/rit/${e(rit.id)}/verwijderen"><button class="btn ghost danger block" data-confirm="${
      segmenten.length || docs.length || kosten.length ? 'Rit annuleren? Registratie, documenten en kosten blijven bewaard.' : 'Deze rit verwijderen?'
    }">${segmenten.length || docs.length || kosten.length ? 'Rit annuleren' : 'Rit verwijderen'}</button></form>`);
  const afronden = stappen.length ? `<section class="card ritacties"><h2>${['gepland', 'onderweg'].includes(rit.status) ? 'Afronden' : 'Acties'}</h2>${stappen.join('')}</section>` : '';

  const instructie = rit.opmerkingen && ['gepland', 'onderweg'].includes(rit.status) ? `<div class="melding rit-instructie"><b>Instructies:</b> ${e(rit.opmerkingen)}</div>` : '';
  return `${kop}${flash(url)}${instructie}
<div class="rit-grid">
  <div class="rit-hoofd">${zendingKaart}${palletKaart}${documenten}${registratie}${kostenKaart}</div>
  <div class="rit-zij">${afronden}${gegevens}${nacalculatie}</div>
</div>`;
}

// ---------------------------------------------------------------- bestanden serveren
const BESTAND_TYPES = {
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12', '.xltx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
  '.csv': 'text/csv; charset=utf-8', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.eml': 'message/rfc822',
};
function docSoortTekst(d) {
  const ext = path.extname(String(d.bestand || '')).toLowerCase();
  if (ext === '.pdf') return `${d.paginas} ${d.paginas === 1 ? 'pagina' : "pagina's"}`;
  return { '.xlsx': 'Excel', '.xlsm': 'Excel', '.xltx': 'Excel', '.csv': 'CSV', '.docx': 'Word', '.eml': 'E-mail' }[ext] || 'Foto';
}
// Inline alleen als de inhoud bij het type past (een PDF moet met %PDF
// beginnen, een foto met de juiste kop); al het andere als download.
// PDF's krijgen geen CSP (de PDF-weergave van de browser weigert die),
// al het andere dat inline getoond wordt een strenge sandbox.
function stuurBestand(res, relPad, naam, { download = false } = {}) {
  if (!relPad || !bestandBestaat(relPad)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bestand niet gevonden.');
  }
  const vol = bestandPad(relPad);
  const ext = path.extname(vol).toLowerCase();
  const kop = Buffer.alloc(16);
  try {
    const fd = fs.openSync(vol, 'r');
    fs.readSync(fd, kop, 0, 16, 0);
    fs.closeSync(fd);
  } catch {
    /* leeg bestand */
  }
  const inhoud = bestandTypeUitInhoud(kop);
  const isPdf = ext === '.pdf' && inhoud === '.pdf';
  const isFoto = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) && inhoud && inhoud !== '.pdf' && inhoud !== '.heic';
  const inline = !download && (isPdf || isFoto);
  if (isPdf) res.removeHeader('Content-Security-Policy');
  res.writeHead(200, {
    'Content-Type': BESTAND_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'private, no-store',
    ...(isPdf ? { 'X-Frame-Options': 'SAMEORIGIN' } : { 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" }),
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${String(naam || 'document').replace(/[^\w.-]/g, '_')}${ext}"`,
  });
  const s = fs.createReadStream(vol);
  s.on('error', () => res.destroy());
  s.pipe(res);
}

// Bronnen voor de viewers (Excel, Word, e-mail): zelfde rechten als de routes hieronder.
registreerBron(/^\/rit\/([^/]+)\/document\/([^/]+)$/, (m, gebruiker) => {
  const rit = haalRit(m[1]);
  if (!rit || !magRitZien(gebruiker, rit)) return null;
  const doc = db.prepare('SELECT * FROM rit_documenten WHERE id = ? AND rit_id = ?').get(m[2], rit.id);
  if (!doc || !bestandBestaat(doc.bestand)) return null;
  return { data: fs.readFileSync(bestandPad(doc.bestand)), naam: `Rit${rit.ritnummer}-${DOC_LABEL[doc.soort] || 'document'}${path.extname(doc.bestand)}` };
});
registreerBron(/^\/rit\/([^/]+)\/bon\/([^/]+)$/, (m, gebruiker) => {
  const rit = haalRit(m[1]);
  if (!rit || !magRitZien(gebruiker, rit)) return null;
  const k = db.prepare('SELECT * FROM rit_kosten WHERE id = ? AND rit_id = ?').get(m[2], rit.id);
  if (!k || !k.bon_bestand || !bestandBestaat(k.bon_bestand)) return null;
  return { data: fs.readFileSync(bestandPad(k.bon_bestand)), naam: `Rit${rit.ritnummer}-bon${path.extname(k.bon_bestand)}` };
});

// ---------------------------------------------------------------- routes
export async function behandelRitten(req, res, url, gebruiker, h) {
  const { pathname } = url;
  const methode = req.method;
  if (pathname !== '/rit' && !pathname.startsWith('/rit/')) return false;
  const toon = (titel, inhoud, status = 200, actief = 'ritten-overzicht') => h.stuurHtml(res, status, h.layout({ titel, actief, gebruiker, inhoud }));
  const geenToegang = () => toon('Geen toegang', '<div class="card"><h1>Geen toegang</h1><p class="muted">Je hebt hiervoor niet genoeg rechten.</p></div>', 403);
  const nietGevonden = () => toon('Niet gevonden', '<div class="card"><h1>Rit niet gevonden</h1><p class="muted"><a href="/chauffeur/uren">Naar de urenregistratie</a></p></div>', 404);
  // Melding als query vóór een eventuele #anker; bestaande query behouden.
  const terug = (pad, { ok, fout } = {}) => {
    const [basis, anker] = String(pad).split('#');
    const q = ok ? `ok=${encodeURIComponent(ok)}` : fout ? `fout=${encodeURIComponent(fout)}` : '';
    return h.redirect(res, `${basis}${q ? `${basis.includes('?') ? '&' : '?'}${q}` : ''}${anker ? `#${anker}` : ''}`);
  };

  // ---- Overzicht ----
  if (pathname === '/rit') {
    if (methode !== 'GET') return h.redirect(res, '/rit'), true;
    if (!magKantoorZien(gebruiker)) return kan(gebruiker, 'mijnwerk', LEZEN) ? h.redirect(res, '/chauffeur/uren') : geenToegang(), true;
    return toon('Ritten', pagOverzicht(gebruiker, url)), true;
  }

  // ---- Nieuwe rit ----
  if (pathname === '/rit/nieuw') {
    if (!magBeheren(gebruiker)) return geenToegang(), true;
    const startNa = url.searchParams.get('start') === '1';
    if (methode === 'GET')
      return (
        toon(
          'Nieuwe rit',
          `<div class="pagehead"><div><h1>Nieuwe rit</h1><p>${
            startNa ? 'Er komt direct een ritnummer. Daarna start je de rit meteen.' : 'Er komt direct een ritnummer. Daarna kan de chauffeur de rit kiezen in de urenregistratie.'
          }</p></div></div>${ritFormulier({ startNa })}`
        ),
        true
      );
    const v = await h.leesFormulier(req);
    const { data, fout } = leesRitFormulier(v);
    if (fout) return toon('Nieuwe rit', `<div class="pagehead"><div><h1>Nieuwe rit</h1></div></div>${ritFormulier({ rit: v, fout, startNa: v.start_na === '1' })}`, 400), true;
    const id = nieuweId();
    db.exec('BEGIN IMMEDIATE');
    let ritnummer;
    try {
      ritnummer = volgendRitnummer();
      db.prepare(
        `INSERT INTO ritten (id, soort, ritnummer, datum, klant_id, naam, ophaal_adres, aflever_adres, referentie, prijs_type, klantprijs, uurtarief, km_tarief,
                             chauffeur_id, voertuig_id, opmerkingen, status, aangemaakt_door, regie_soort, pallet_tarief, aantal_pallets)
         VALUES (?, 'registratie', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'gepland', ?, ?, ?, ?)`
      ).run(
        id,
        ritnummer,
        data.datum,
        data.klant_id,
        data.naam,
        data.ophaal_adres,
        data.aflever_adres,
        data.referentie,
        data.prijs_type,
        data.klantprijs,
        data.uurtarief,
        data.km_tarief,
        data.chauffeur_id,
        data.voertuig_id,
        data.opmerkingen,
        gebruiker.id,
        data.regie_soort,
        data.pallet_tarief,
        data.aantal_pallets
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    db.prepare('UPDATE ritten SET tariefafspraak_id = ? WHERE id = ?').run(data.tariefafspraak_id, id);
    logActie(gebruiker, 'Rit aangemaakt', 'rit', id, `Rit ${ritnummer}`);
    // Vanuit de ritregistratie: meteen naar het startformulier met deze rit gekozen.
    if (v.start_na === '1' && kan(gebruiker, 'mijnwerk', BEWERKEN)) return h.redirect(res, `/chauffeur/uren?rit=${id}&nieuw=${ritnummer}#starten`), true;
    return terug(`/rit/${id}`, { ok: `Rit ${ritnummer} is aangemaakt.` }), true;
  }

  const m = pathname.match(/^\/rit\/([^/]+)(?:\/(.+))?$/);
  if (!m) return nietGevonden(), true;
  const rit = haalRit(m[1]);
  if (!rit || !magRitZien(gebruiker, rit)) return nietGevonden(), true;
  const sub = m[2] || '';
  const ritPad = `/rit/${rit.id}`;

  if (!sub && methode === 'GET') {
    if (!rit.factuur_id) h.herberekenRit(rit.id);
    return toon(`Rit ${rit.ritnummer}`, pagRit(gebruiker, haalRit(rit.id), url, h), 200, magKantoorZien(gebruiker) ? 'ritten-overzicht' : 'urenregistratie'), true;
  }

  // ---- Wijzigen ----
  if (sub === 'bewerken') {
    if (!magBeheren(gebruiker)) return geenToegang(), true;
    if (rit.factuur_id) return terug(ritPad, { fout: 'Deze rit staat op een factuur en kan niet meer worden gewijzigd.' }), true;
    const kopHtml = `<div class="pagehead"><div><h1>Rit ${e(String(rit.ritnummer))} wijzigen</h1></div><a class="btn sm" href="${ritPad}">← Terug</a></div>`;
    if (methode === 'GET') return toon(`Rit ${rit.ritnummer}`, `${kopHtml}${ritFormulier({ rit, nieuw: false })}`), true;
    const v = await h.leesFormulier(req);
    const { data, fout } = leesRitFormulier(v);
    if (fout) return toon(`Rit ${rit.ritnummer}`, `${kopHtml}${ritFormulier({ rit: { ...v, id: rit.id }, fout, nieuw: false })}`, 400), true;
    db.prepare(
      `UPDATE ritten SET datum = ?, klant_id = ?, naam = ?, ophaal_adres = ?, aflever_adres = ?, referentie = ?, prijs_type = ?, klantprijs = ?, uurtarief = ?,
       km_tarief = ?, opmerkingen = ?, regie_soort = ?, pallet_tarief = ?,
       aantal_pallets = CASE WHEN ? IS NULL THEN aantal_pallets ELSE ? END, bijgewerkt_op = datetime('now') WHERE id = ? AND factuur_id IS NULL`
    ).run(
      data.datum,
      data.klant_id,
      data.naam,
      data.ophaal_adres,
      data.aflever_adres,
      data.referentie,
      data.prijs_type,
      data.klantprijs,
      data.uurtarief,
      data.km_tarief,
      data.opmerkingen,
      data.regie_soort,
      data.pallet_tarief,
      data.aantal_pallets,
      data.aantal_pallets,
      rit.id
    );
    // De klant van de geregistreerde delen loopt mee.
    db.prepare('UPDATE opdrachten SET klant_id = ? WHERE rit_id = ?').run(data.klant_id, rit.id);
    h.herberekenRit(rit.id);
    db.prepare('UPDATE ritten SET tariefafspraak_id = ? WHERE id = ?').run(data.tariefafspraak_id, rit.id);
    logActie(gebruiker, 'Rit gewijzigd', 'rit', rit.id, `Rit ${rit.ritnummer}`);
    return terug(ritPad, { ok: 'Opgeslagen.' }), true;
  }

  // ---- Documenten ----
  const docMatch = sub.match(/^document\/([^/]+)(\/verwijderen)?$/);
  if (docMatch) {
    const doc = db.prepare('SELECT * FROM rit_documenten WHERE id = ? AND rit_id = ?').get(docMatch[1], rit.id);
    if (!doc) return nietGevonden(), true;
    if (!docMatch[2] && methode === 'GET') return stuurBestand(res, doc.bestand, `Rit${rit.ritnummer}-${DOC_LABEL[doc.soort] || 'document'}`, { download: url.searchParams.get('download') === '1' }), true;
    if (docMatch[2] && methode === 'POST') {
      if (!magRitAanvullen(gebruiker, rit) || !(magBeheren(gebruiker) || doc.geupload_door === gebruiker.id)) return geenToegang(), true;
      db.prepare('DELETE FROM rit_documenten WHERE id = ?').run(doc.id);
      verwijderBestand(doc.bestand);
      logActie(gebruiker, 'Ritdocument verwijderd', 'rit', rit.id, `${DOC_LABEL[doc.soort] || doc.soort}`);
      return terug(`${ritPad}#documenten`), true;
    }
  }
  if (sub === 'documenten' && methode === 'POST') {
    if (!magRitAanvullen(gebruiker, rit)) return geenToegang(), true;
    let velden;
    let bestanden;
    try {
      ({ velden, bestanden } = await leesMultipart(req, { maxBytes: 60 * 1024 * 1024 }));
      bestanden = bestanden.filter((b) => b.data && b.data.length);
      if (!bestanden.length) throw new Error('Maak eerst een foto of kies een bestand.');
      if (bestanden.length > 40) throw new Error("Maximaal 40 pagina's per keer.");
      for (const b of bestanden) if (!documentTypeUitInhoud(b.data, b.bestandsnaam)) throw new Error(DOCUMENT_FOUT);
    } catch (fout) {
      return terug(ritPad, { fout: fout.message }), true;
    }
    const soort = DOC_LABEL[velden.soort] ? velden.soort : 'overig';
    const omschrijving = String(velden.omschrijving || '').trim().slice(0, 120) || null;
    const jpegs = bestanden.filter((b) => bestandTypeUitInhoud(b.data) === '.jpg').map((b) => b.data);
    const overig = bestanden.filter((b) => bestandTypeUitInhoud(b.data) !== '.jpg');
    const zendingId = velden.zending_id && db.prepare('SELECT id FROM rit_zendingen WHERE id = ? AND rit_id = ?').get(String(velden.zending_id), rit.id) ? String(velden.zending_id) : null;
    const ins = db.prepare('INSERT INTO rit_documenten (id, rit_id, soort, bestand, paginas, omschrijving, geupload_door, zending_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const basis = `rit${rit.ritnummer}-${soort}`;
    let aantal = 0;
    if (jpegs.length) {
      const pdf = pdfVanJpegs(jpegs);
      if (pdf) {
        ins.run(nieuweId(), rit.id, soort, slaBestandOp(pdf.pdf, `${basis}-scan.pdf`, 'ritten'), pdf.paginas, omschrijving, gebruiker.id, zendingId);
        aantal++;
      } else {
        for (const j of jpegs) overig.push({ data: j, bestandsnaam: `${basis}.jpg` });
      }
    }
    for (const b of overig) {
      const ext = b.bestandsnaam ? documentTypeUitInhoud(b.data, b.bestandsnaam) || '' : '';
      // Aantal pagina's van een geüploade PDF (globaal, voor de lijst).
      const paginas = bestandTypeUitInhoud(b.data) === '.pdf' ? Math.max(1, (b.data.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length) : 1;
      ins.run(nieuweId(), rit.id, soort, slaBestandOp(b.data, `${basis}${ext}`, 'ritten', { document: true }), paginas, omschrijving, gebruiker.id, zendingId);
      aantal++;
    }
    logActie(gebruiker, 'Ritdocument toegevoegd', 'rit', rit.id, `${DOC_LABEL[soort]} (${bestanden.length} bestand(en))`);
    return terug(ritPad, { ok: `${DOC_LABEL[soort]} opgeslagen${bestanden.length > 1 && jpegs.length > 1 ? ` (${jpegs.length} pagina's)` : ''}.` }), true;
  }

  // ---- Kosten ----
  const bonMatch = sub.match(/^bon\/([^/]+)$/);
  if (bonMatch && methode === 'GET') {
    const k = db.prepare('SELECT * FROM rit_kosten WHERE id = ? AND rit_id = ?').get(bonMatch[1], rit.id);
    if (!k || !k.bon_bestand) return nietGevonden(), true;
    return stuurBestand(res, k.bon_bestand, `Rit${rit.ritnummer}-bon`, { download: url.searchParams.get('download') === '1' }), true;
  }
  const kostWegMatch = sub.match(/^kosten\/([^/]+)\/verwijderen$/);
  if (kostWegMatch && methode === 'POST') {
    const k = db.prepare('SELECT * FROM rit_kosten WHERE id = ? AND rit_id = ?').get(kostWegMatch[1], rit.id);
    if (!k) return nietGevonden(), true;
    if (!magKostenAanpassen(gebruiker, rit) || !(magBeheren(gebruiker) || k.geboekt_door === gebruiker.id)) return geenToegang(), true;
    db.prepare('DELETE FROM rit_kosten WHERE id = ?').run(k.id);
    if (k.bon_bestand) verwijderBestand(k.bon_bestand);
    h.herberekenRit(rit.id);
    await werkConceptBij(rit, h);
    logActie(gebruiker, 'Ritkosten verwijderd', 'rit', rit.id, `${KOSTEN_LABEL[k.soort] || k.soort} ${euro(k.bedrag)}`);
    return terug(`${ritPad}#kosten`), true;
  }
  const kostWijzigMatch = sub.match(/^kosten\/([^/]+)$/);
  if (kostWijzigMatch && methode === 'POST') {
    const k = db.prepare('SELECT * FROM rit_kosten WHERE id = ? AND rit_id = ?').get(kostWijzigMatch[1], rit.id);
    if (!k) return nietGevonden(), true;
    if (!magKostenAanpassen(gebruiker, rit) || !(magBeheren(gebruiker) || k.geboekt_door === gebruiker.id)) return geenToegang(), true;
    const v = await h.leesFormulier(req);
    const bedrag = getal(v.bedrag);
    if (bedrag === null || bedrag <= 0 || bedrag > 1e6) return terug(`${ritPad}?kosten=${k.id}#kosten`, { fout: 'Vul een geldig bedrag in.' }), true;
    const soort = KOSTEN_LABEL[v.soort] ? v.soort : k.soort;
    const datum = /^\d{4}-\d{2}-\d{2}$/.test(String(v.datum || '')) ? v.datum : k.datum;
    const door = rit.prijs_type === 'regie' && v.doorbelasten_veld ? (v.doorbelasten ? 1 : 0) : k.doorbelasten;
    db.prepare('UPDATE rit_kosten SET soort = ?, bedrag = ?, datum = ?, omschrijving = ?, doorbelasten = ? WHERE id = ?').run(soort, r2(bedrag), datum, String(v.omschrijving || '').trim().slice(0, 200) || null, door ?? null, k.id);
    h.herberekenRit(rit.id);
    await werkConceptBij(rit, h);
    logActie(gebruiker, 'Ritkosten gewijzigd', 'rit', rit.id, `${KOSTEN_LABEL[k.soort] || k.soort} ${euro(k.bedrag)} → ${KOSTEN_LABEL[soort]} ${euro(bedrag)}`);
    return terug(`${ritPad}#kosten`, { ok: 'Kosten aangepast.' }), true;
  }
  if (sub === 'kosten' && methode === 'POST') {
    if (!magKostenAanpassen(gebruiker, rit)) return geenToegang(), true;
    let velden;
    let bestanden;
    try {
      ({ velden, bestanden } = await leesMultipart(req, { maxBytes: 25 * 1024 * 1024 }));
      bestanden = bestanden.filter((b) => b.veld === 'bon' && b.data && b.data.length);
      for (const b of bestanden) if (!bestandTypeUitInhoud(b.data)) throw new Error(UPLOAD_FOUT);
    } catch (fout) {
      return terug(ritPad, { fout: fout.message }), true;
    }
    const bedrag = getal(velden.bedrag);
    if (bedrag === null || bedrag <= 0 || bedrag > 1e6) return terug(ritPad, { fout: 'Vul een geldig bedrag in.' }), true;
    const soort = KOSTEN_LABEL[velden.soort] ? velden.soort : 'overig';
    let bon = null;
    if (bestanden[0]) {
      const b = bestanden[0];
      const scan = bestandTypeUitInhoud(b.data) === '.jpg' ? pdfVanJpegs([b.data]) : null;
      bon = scan ? slaBestandOp(scan.pdf, `rit${rit.ritnummer}-bon-${soort}-scan.pdf`, 'ritten') : slaBestandOp(b.data, `rit${rit.ritnummer}-bon-${soort}`, 'ritten');
    }
    db.prepare('INSERT INTO rit_kosten (id, rit_id, datum, soort, omschrijving, bedrag, bon_bestand, geboekt_door, doorbelasten) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      nieuweId(),
      rit.id,
      velden.datum || huidigeDatum(),
      soort,
      String(velden.omschrijving || '').trim().slice(0, 200) || null,
      r2(bedrag),
      bon,
      gebruiker.id,
      rit.prijs_type === 'regie' && velden.doorbelasten_veld ? (velden.doorbelasten ? 1 : 0) : null
    );
    h.herberekenRit(rit.id);
    await werkConceptBij(rit, h);
    logActie(gebruiker, 'Ritkosten geboekt', 'rit', rit.id, `${KOSTEN_LABEL[soort]} ${euro(bedrag)}`);
    return terug(ritPad, { ok: `${KOSTEN_LABEL[soort]} ${euro(bedrag)} geboekt.` }), true;
  }

  // ---- Zendingen (groupage) ----
  if (methode === 'POST' && (sub === 'zendingen' || /^zending\/[^/]+(\/verwijderen)?$/.test(sub))) {
    if (!magBeheren(gebruiker)) return geenToegang(), true;
    if (rit.prijs_type !== 'groupage') return terug(ritPad, { fout: 'Dit is geen groupagerit.' }), true;
    const zm = sub.match(/^zending\/([^/]+)(\/verwijderen)?$/);
    const z = zm ? db.prepare('SELECT * FROM rit_zendingen WHERE id = ? AND rit_id = ?').get(zm[1], rit.id) : null;
    if (zm && !z) return nietGevonden(), true;
    if (z && z.factuur_id) return terug(ritPad, { fout: 'Deze zending staat op een factuur en kan niet meer worden gewijzigd.' }), true;
    if (zm && zm[2]) {
      db.prepare('UPDATE rit_documenten SET zending_id = NULL WHERE zending_id = ?').run(z.id);
      db.prepare('DELETE FROM rit_zendingen WHERE id = ? AND factuur_id IS NULL').run(z.id);
      h.herberekenRit(rit.id);
      logActie(gebruiker, 'Zending verwijderd', 'rit', rit.id, `Rit ${rit.ritnummer}`);
      return terug(`${ritPad}`, { ok: 'Zending verwijderd.' }), true;
    }
    const v = await h.leesFormulier(req);
    const klant = db.prepare('SELECT id, naam FROM klanten WHERE id = ?').get(String(v.klant_id || ''));
    const zPrijs = getal(v.prijs);
    const pallets = getal(v.pallets);
    if (!klant) return terug(ritPad, { fout: 'Kies de klant van de zending.' }), true;
    if (zPrijs === null || zPrijs <= 0 || zPrijs > 1e7) return terug(ritPad, { fout: 'Vul de vaste prijs van de zending in.' }), true;
    const tk = (w, max) => String(w || '').trim().slice(0, max) || null;
    const waarden = [klant.id, tk(v.referentie, 100), tk(v.omschrijving, 200), tk(v.laad_adres, 200), tk(v.los_adres, 200), pallets !== null && pallets >= 0 ? r2(pallets) : null, r2(zPrijs)];
    if (z) {
      db.prepare('UPDATE rit_zendingen SET klant_id = ?, referentie = ?, omschrijving = ?, laad_adres = ?, los_adres = ?, pallets = ?, prijs = ? WHERE id = ? AND factuur_id IS NULL').run(...waarden, z.id);
    } else {
      const volgorde = db.prepare('SELECT COALESCE(MAX(volgorde), 0) + 1 AS n FROM rit_zendingen WHERE rit_id = ?').get(rit.id).n;
      // Staat de rit al klaar voor facturatie, dan de nieuwe zending ook.
      const status = rit.factuur_status === 'vrijgegeven' || rit.factuur_status === 'gefactureerd' ? 'vrijgegeven' : 'open';
      db.prepare(
        'INSERT INTO rit_zendingen (id, rit_id, volgorde, klant_id, referentie, omschrijving, laad_adres, los_adres, pallets, prijs, factuur_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(nieuweId(), rit.id, volgorde, ...waarden, status);
      if (rit.factuur_status === 'gefactureerd') db.prepare("UPDATE ritten SET factuur_status = 'vrijgegeven' WHERE id = ?").run(rit.id);
    }
    h.herberekenRit(rit.id);
    logActie(gebruiker, z ? 'Zending gewijzigd' : 'Zending toegevoegd', 'rit', rit.id, `Rit ${rit.ritnummer}: ${klant.naam}`);
    return terug(ritPad, { ok: z ? 'Zending opgeslagen.' : `Zending voor ${klant.naam} toegevoegd.` }), true;
  }

  // ---- Pallets ----
  if (sub === 'pallets' && methode === 'POST') {
    if (!magRitAanvullen(gebruiker, rit)) return geenToegang(), true;
    const v = await h.leesFormulier(req);
    const n = getal(v.aantal_pallets);
    if (n === null || n < 0 || n > 100000) return terug(ritPad, { fout: 'Vul een geldig aantal pallets in.' }), true;
    db.prepare("UPDATE ritten SET aantal_pallets = ?, bijgewerkt_op = datetime('now') WHERE id = ? AND factuur_id IS NULL").run(r2(n), rit.id);
    h.herberekenRit(rit.id);
    logActie(gebruiker, 'Aantal pallets ingevuld', 'rit', rit.id, `Rit ${rit.ritnummer}: ${n}`);
    return terug(ritPad, { ok: `Aantal pallets opgeslagen (${String(r2(n)).replace('.', ',')}).` }), true;
  }

  // ---- Status ----
  if (methode === 'POST' && sub === 'afronden') {
    const mag = magBeheren(gebruiker) || kan(gebruiker, 'mijnwerk', BEWERKEN);
    if (!mag) return geenToegang(), true;
    if (db.prepare("SELECT 1 FROM opdrachten WHERE rit_id = ? AND status = 'bezig'").get(rit.id))
      return terug(ritPad, { fout: 'Er wordt nog op deze rit gereden. Stop eerst in de urenregistratie.' }), true;
    const v = await h.leesFormulier(req);
    const n = db.prepare("UPDATE ritten SET status = 'afgerond', afgerond_op = datetime('now'), bijgewerkt_op = datetime('now') WHERE id = ? AND status IN ('gepland', 'onderweg')").run(rit.id).changes;
    h.herberekenRit(rit.id);
    let klaarFout = '';
    if (n && v.klaarzetten === '1' && magKlaarzetten(gebruiker)) {
      klaarFout = prijsOntbreekt(haalRit(rit.id));
      if (!klaarFout) zetKlaar(rit.id, true);
    }
    logActie(gebruiker, 'Rit afgerond', 'rit', rit.id, `Rit ${rit.ritnummer}`);
    if (klaarFout) return terug(ritPad, { fout: `Rit afgerond, maar nog niet klaargezet: ${klaarFout}` }), true;
    return terug(ritPad, { ok: v.klaarzetten === '1' && magKlaarzetten(gebruiker) ? 'Rit afgerond en klaargezet voor facturatie.' : 'Rit afgerond.' }), true;
  }
  // Directie stopt een deel dat nog op "rijden" staat (rit al afgerond/gefactureerd).
  if (methode === 'POST' && sub === 'deel-stoppen') {
    if (!magBeheren(gebruiker)) return geenToegang(), true;
    const v = await h.leesFormulier(req);
    const o = db.prepare("SELECT * FROM opdrachten WHERE id = ? AND rit_id = ? AND status = 'bezig'").get(String(v.opdracht_id || ''), rit.id);
    if (!o) return terug(ritPad, { fout: 'Dit deel staat niet meer op rijden.' }), true;
    const tijd = /^\d{2}:\d{2}$/.test(v.eind_tijd || '') ? v.eind_tijd : null;
    const km = Number(v.eind_km);
    if (!tijd || !Number.isFinite(km) || (o.start_km != null && km < o.start_km)) return terug(ritPad, { fout: 'Vul een geldige eindtijd en kilometerstand in (niet lager dan bij het starten).' }), true;
    db.prepare("UPDATE dagregels SET tijd_vertrek = ? WHERE opdracht_id = ? AND tijd_aankomst IS NOT NULL AND tijd_vertrek IS NULL").run(tijd, o.id);
    db.prepare("UPDATE opdrachten SET eind_tijd = ?, eind_km = ?, status = 'afgerond' WHERE id = ?").run(tijd, km, o.id);
    if (!db.prepare("SELECT 1 FROM opdrachten WHERE werkdag_id = ? AND status = 'bezig'").get(o.werkdag_id))
      db.prepare("UPDATE werkdagen SET eind_tijd = ?, status = 'afgerond' WHERE id = ? AND status = 'bezig'").run(tijd, o.werkdag_id);
    if (h.splitsOverMiddernacht) h.splitsOverMiddernacht(o.id);
    h.herberekenRit(rit.id);
    logActie(gebruiker, 'Rijden gestopt door kantoor', 'rit', rit.id, `Rit ${rit.ritnummer}, ${tijd}, ${km} km`);
    return terug(ritPad, { ok: 'Het deel is gestopt.' }), true;
  }
  if (methode === 'POST' && sub === 'markering-terug') {
    if (!magKlaarzetten(gebruiker)) return geenToegang(), true;
    const n =
      db.prepare("UPDATE ritten SET factuur_status = 'vrijgegeven', gefactureerd = 0 WHERE id = ? AND factuur_id IS NULL AND factuur_status = 'gefactureerd'").run(rit.id).changes +
      db.prepare("UPDATE rit_zendingen SET factuur_status = 'vrijgegeven' WHERE rit_id = ? AND factuur_id IS NULL AND factuur_status = 'gefactureerd'").run(rit.id).changes;
    if (n && rit.prijs_type === 'groupage') db.prepare("UPDATE ritten SET factuur_status = 'vrijgegeven', gefactureerd = 0 WHERE id = ?").run(rit.id);
    logActie(gebruiker, 'Markering gefactureerd teruggezet', 'rit', rit.id, `Rit ${rit.ritnummer}`);
    return terug(ritPad, { ok: 'De rit staat weer klaar voor facturatie.' }), true;
  }
  if (methode === 'POST' && (sub === 'klaarzetten' || sub === 'terugzetten')) {
    if (!magKlaarzetten(gebruiker)) return geenToegang(), true;
    if (sub === 'klaarzetten') {
      const v = await h.leesFormulier(req);
      const naLijst = v.terug === 'lijst';
      h.herberekenRit(rit.id);
      const r = haalRit(rit.id);
      const ontbreekt = prijsOntbreekt(r);
      if (ontbreekt) return terug(ritPad, { fout: ontbreekt }), true;
      if (db.prepare("SELECT 1 FROM opdrachten WHERE rit_id = ? AND status = 'bezig'").get(rit.id)) return terug(ritPad, { fout: 'Er wordt nog op deze rit gereden. Eerst stoppen, dan klaarzetten.' }), true;
      if (r.status === 'afgerond') zetKlaar(rit.id, true);
      logActie(gebruiker, 'Rit klaargezet voor facturatie', 'rit', rit.id, `Rit ${rit.ritnummer}`);
      if (naLijst) return h.redirect(res, `/rit?tab=afgerond&ok=${encodeURIComponent(`Rit ${rit.ritnummer} staat klaar voor facturatie.`)}`), true;
      return terug(ritPad, { ok: 'Klaargezet voor facturatie.' }), true;
    }
    zetKlaar(rit.id, false);
    logActie(gebruiker, 'Rit terug van facturatie', 'rit', rit.id, `Rit ${rit.ritnummer}`);
    return terug(ritPad, { ok: 'Teruggezet; de rit staat niet meer klaar voor facturatie.' }), true;
  }
  if (methode === 'POST' && sub === 'heropenen') {
    if (!magBeheren(gebruiker)) return geenToegang(), true;
    if (zendingOpFactuur(rit.id)) return terug(ritPad, { fout: 'Er staat al een zending van deze rit op een factuur.' }), true;
    zetKlaar(rit.id, false);
    db.prepare(
      `UPDATE ritten SET status = CASE WHEN EXISTS (SELECT 1 FROM opdrachten o WHERE o.rit_id = ritten.id) THEN 'onderweg' ELSE 'gepland' END,
       afgerond_op = NULL, factuur_status = 'open', vrijgegeven_op = NULL, bijgewerkt_op = datetime('now')
       WHERE id = ? AND status = 'afgerond' AND factuur_id IS NULL`
    ).run(rit.id);
    logActie(gebruiker, 'Rit heropend', 'rit', rit.id, `Rit ${rit.ritnummer}`);
    return terug(ritPad, { ok: 'Rit heropend.' }), true;
  }
  // Status wijzigen bovenaan de ritpagina (V42).
  if (methode === 'POST' && sub === 'status') {
    if (!magBeheren(gebruiker)) return geenToegang(), true;
    const v = await h.leesFormulier(req);
    if (rit.factuur_id || zendingOpFactuur(rit.id)) return terug(ritPad, { fout: 'Deze rit (of een zending ervan) staat op een factuur; de status kan niet meer veranderen.' }), true;
    if (v.vrijgeven === '1') {
      if (db.prepare("SELECT 1 FROM opdrachten WHERE rit_id = ? AND status = 'bezig'").get(rit.id)) return terug(ritPad, { fout: 'Er wordt nog op deze rit gereden. Eerst stoppen.' }), true;
      // Rit wordt van niemand: een andere chauffeur kan verder. Delen tot nu blijven bij de oude chauffeur.
      db.prepare("UPDATE ritten SET chauffeur_id = NULL, status = CASE WHEN status = 'onderweg' THEN 'gepland' ELSE status END, bijgewerkt_op = datetime('now') WHERE id = ?").run(rit.id);
      logActie(gebruiker, 'Rit vrijgegeven voor andere chauffeur', 'rit', rit.id, `Rit ${rit.ritnummer}`);
      return terug(ritPad, { ok: 'De rit is vrijgegeven: elke chauffeur kan hem nu kiezen.' }), true;
    }
    const nieuw = String(v.status || '');
    if (!STATUS_LABEL[nieuw]) return terug(ritPad, { fout: 'Onbekende status.' }), true;
    if (nieuw === rit.status) return terug(ritPad, {}), true;
    const rijdt = db.prepare("SELECT 1 FROM opdrachten WHERE rit_id = ? AND status = 'bezig'").get(rit.id);
    if (rijdt && nieuw !== 'onderweg') return terug(ritPad, { fout: 'Er wordt nog op deze rit gereden. Laat de chauffeur eerst stoppen (of gebruik Rijden stoppen).' }), true;
    if (nieuw === 'afgerond') {
      db.prepare("UPDATE ritten SET status = 'afgerond', afgerond_op = COALESCE(afgerond_op, datetime('now')), bijgewerkt_op = datetime('now') WHERE id = ?").run(rit.id);
    } else {
      // Terug naar nieuw/onderweg/geannuleerd: ook terug van de facturatie.
      zetKlaar(rit.id, false);
      db.prepare(
        `UPDATE ritten SET status = ?, afgerond_op = NULL, factuur_status = CASE WHEN factuur_status = 'gefactureerd' AND factuur_id IS NULL THEN 'open' ELSE factuur_status END,
         gefactureerd = CASE WHEN factuur_id IS NULL THEN 0 ELSE gefactureerd END, vrijgegeven_op = NULL,
         chauffeur_id = CASE WHEN ? = 'gepland' THEN NULL ELSE chauffeur_id END, bijgewerkt_op = datetime('now') WHERE id = ?`
      ).run(nieuw, nieuw, rit.id);
    }
    h.herberekenRit(rit.id);
    logActie(gebruiker, 'Ritstatus gewijzigd', 'rit', rit.id, `Rit ${rit.ritnummer}: ${STATUS_LABEL[rit.status] || rit.status} → ${STATUS_LABEL[nieuw]}`);
    return terug(ritPad, { ok: `Status gewijzigd naar ${STATUS_LABEL[nieuw]}.` }), true;
  }
  if (methode === 'POST' && sub === 'verwijderen') {
    if (!magBeheren(gebruiker, BEHEER)) return geenToegang(), true;
    if (rit.factuur_id || zendingOpFactuur(rit.id)) return terug(ritPad, { fout: 'Deze rit (of een zending ervan) staat op een factuur.' }), true;
    if (db.prepare("SELECT 1 FROM opdrachten WHERE rit_id = ? AND status = 'bezig'").get(rit.id)) return terug(ritPad, { fout: 'Er wordt nog op deze rit gereden.' }), true;
    const inGebruik =
      db.prepare('SELECT 1 FROM opdrachten WHERE rit_id = ?').get(rit.id) ||
      db.prepare('SELECT 1 FROM rit_documenten WHERE rit_id = ?').get(rit.id) ||
      db.prepare('SELECT 1 FROM rit_kosten WHERE rit_id = ?').get(rit.id);
    if (inGebruik) {
      db.prepare("UPDATE ritten SET status = 'geannuleerd', factuur_status = 'open', vrijgegeven_op = NULL, bijgewerkt_op = datetime('now') WHERE id = ? AND factuur_id IS NULL").run(rit.id);
      logActie(gebruiker, 'Rit geannuleerd', 'rit', rit.id, `Rit ${rit.ritnummer}`);
      return terug(ritPad, { ok: 'Rit geannuleerd.' }), true;
    }
    db.prepare('DELETE FROM ritten WHERE id = ? AND factuur_id IS NULL').run(rit.id);
    logActie(gebruiker, 'Rit verwijderd', 'rit', rit.id, `Rit ${rit.ritnummer}`);
    return h.redirect(res, magKantoorZien(gebruiker) ? '/rit?ok=' + encodeURIComponent(`Rit ${rit.ritnummer} verwijderd.`) : '/chauffeur/uren'), true;
  }

  return nietGevonden(), true;
}
