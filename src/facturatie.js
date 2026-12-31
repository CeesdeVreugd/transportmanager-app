// Facturatie (vanaf V12): verkoopfacturen en grootboek.
//
// Werkwijze
//  1. Vrijgeven – afgeronde ritten en uren (opdrachten van werkdagen) worden
//     door de planning of de administratie "vrijgegeven voor facturatie".
//  2. Factuur maken – per klant wordt van alles wat vrijgegeven is een
//     conceptfactuur gemaakt. Regels zijn aan te passen, los toe te voegen of
//     te verwijderen (de rit/uren gaan dan terug naar "vrijgegeven").
//  3. Goedkeuren (instelbaar) – zijn er goedkeurders ingesteld, dan gaat de
//     factuur pas de deur uit als iedereen hem heeft goedgekeurd.
//  4. Versturen – de app kent het factuurnummer toe (jaar + volgnummer,
//     bijv. 20260001), maakt de PDF en het UBL-bestand, mailt beide naar de
//     klant (vanaf het ingestelde postvak, bijv. administratie@) en apart naar
//     de verkoopfactuur-inbox van Reeleezee, waar de boekhouder hem boekt.
//  5. Betaald / crediteren – betaling wordt in de app afgevinkt; een
//     creditfactuur draait (een deel van) een factuur terug.
//
// Statussen: concept → ter_goedkeuring → definitief → verstuurd → betaald.
// "definitief" = nummer en PDF zijn er, maar versturen is (nog) niet gelukt.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { viewerAttr, viewerUrl } from './viewers.js';
import path from 'node:path';
import db, { DATA_DIR, nieuweId, appInstelling, zetAppInstelling } from './db.js';
import { escapeHtml as e, icoon } from './render.js';
import { kan, laadRechten, LEZEN, BEWERKEN, BEHEER } from './rechten.js';
import { logActie } from './inloggen.js';
import { stuurPushNaarGebruiker } from './push.js';
import { verstuurMailMetBijlagen, mailIngesteld, zakelijkeMailHtml } from './mail.js';
import { TALEN, taalCode, tekst, datumT } from './talen.js';
import { regieSoort, DOC_SOORTEN, doorbelasteKosten, KOSTEN_LABEL } from './ritten.js';
import { maakFactuurPdf, maakFactuurUbl, maakReeleezeeXml, berekenTotalen, BTW, euro, rond, adresAangevuld, landCode, straatEnNummer, metRegelDatum, metRegelReferentie } from './factuurdocument.js';
import { huidigeDatum } from './tijd.js';
import { beheerTabs } from './beheer.js';
import { randomUUID } from 'node:crypto';
import * as rlz from './reeleezee.js';
import branding from './branding.js';

const FACTUREN_DIR = path.join(DATA_DIR, 'facturen');

// ---------------------------------------------------------------- instellingen
const STANDAARD = {
  bedrijf_naam: branding.bedrijfsnaam,
  betaaltermijn: '30',
  afzender: 'administratie@devreugd-dt.nl',
  mail_onderwerp: 'Factuur {nummer} – {bedrijf}',
  mail_tekst:
    'Geachte heer/mevrouw,\n\nIn de bijlage vindt u factuur {nummer} van {bedrijf} voor een bedrag van {bedrag}, te voldoen vóór {vervaldatum}.\n\nHeeft u vragen over deze factuur? Beantwoord dan gerust deze e-mail.\n\nMet vriendelijke groet,',
  credit_onderwerp: 'Creditfactuur {nummer} – {bedrijf}',
  credit_tekst: 'Geachte heer/mevrouw,\n\nIn de bijlage vindt u creditfactuur {nummer} van {bedrijf} voor een bedrag van {bedrag}.\n\nMet vriendelijke groet,',
};
export function inst(sleutel) {
  const w = appInstelling(`fact_${sleutel}`);
  return w !== null && w !== undefined && w !== '' ? w : STANDAARD[sleutel] ?? '';
}
function bedrijf() {
  const b = {};
  for (const k of ['naam', 'adres', 'postcode', 'plaats', 'telefoon', 'email', 'website', 'kvk', 'btw', 'iban', 'bic', 'slogan', 'voorwaarden']) b[k] = inst(`bedrijf_${k}`);
  b.land = 'NL';
  return adresAangevuld(b);
}
// Adres in één regel (zoals Google het geeft: "De Vlasman 6, 6669 ND Dodewaard")
// terwijl postcode en plaats leeg zijn: die eruit halen, zodat de factuur en de
// controle vóór versturen ze wel zien.
export { adresAangevuld };
function goedkeurderIds() {
  const ids = String(inst('goedkeurders') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!ids.length) return [];
  const actief = new Set(
    db.prepare(`SELECT id FROM gebruikers WHERE actief = 1 AND verwijderd = 0 AND id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => r.id)
  );
  return ids.filter((id) => actief.has(id));
}
function splitsAdressen(t) {
  return String(t || '')
    .split(/[;,\s]+/)
    .map((s) => s.trim())
    .filter((s) => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(s));
}

// ---------------------------------------------------------------- hulpjes
const r2 = (n) => rond(n);
function getal(v, std = 0) {
  const t = String(v ?? '').trim();
  if (!t) return std;
  // "1.250" (duizendtal) en "1.250,50" → 1250 / 1250.5; "47.5" en "47,5" → 47.5
  const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : /^-?\d{1,3}(\.\d{3})+$/.test(t) ? t.replace(/\./g, '') : t);
  return Number.isFinite(n) ? n : std;
}
// Tijdstempels (ISO met Z of SQLite "jjjj-mm-dd uu:mm:ss") zijn UTC: omzetten naar Nederlandse tijd (V106).
function naarNl(waarde) {
  const t = String(waarde || '');
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) return null;
  const d = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(t) ? t : `${t.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('nl-NL', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return { datum: `${p.day}-${p.month}-${p.year}`, tijd: `${p.hour}:${p.minute}` };
}
function datumNl(iso) {
  const nl = naarNl(iso);
  if (nl) return nl.datum;
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}
function datumTijdNl(iso) {
  const nl = naarNl(iso);
  return nl ? `${nl.datum} ${nl.tijd}` : datumNl(iso);
}
function plusDagen(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function grootboekOpNummer(nummer) {
  return (
    db.prepare('SELECT * FROM grootboekrekeningen WHERE nummer = ? AND actief = 1').get(String(nummer)) ||
    (String(nummer).startsWith('8') ? db.prepare("SELECT * FROM grootboekrekeningen WHERE soort = 'omzet' AND actief = 1 ORDER BY nummer LIMIT 1").get() : null) ||
    null
  );
}
const STATUS = {
  concept: ['Concept', ''],
  ter_goedkeuring: ['Ter goedkeuring', 'b-warn'],
  definitief: ['Niet verstuurd', 'b-bad'],
  verstuurd: ['Open', 'b-blue'],
  betaald: ['Betaald', 'b-ok'],
};
function statusBadge(f) {
  let [label, cls] = STATUS[f.status] || [f.status, ''];
  if (f.soort === 'credit' && f.status === 'verstuurd') {
    label = 'Verstuurd';
    cls = 'b-ok';
  } else if (f.status === 'verstuurd' && f.vervaldatum && f.vervaldatum < huidigeDatum()) {
    label = 'Vervallen';
    cls = 'b-bad';
  }
  return `<span class="badge ${cls}">${e(label)}</span>`;
}
function factuurTitel(f) {
  const soort = f.soort === 'credit' ? 'Creditfactuur' : 'Factuur';
  return f.nummer ? `${soort} ${f.nummer}` : `${soort} (concept)`;
}
function log(f, gebruiker, actie, details = null) {
  db.prepare('INSERT INTO factuur_log (factuur_id, gebruiker_id, wie, actie, details, op) VALUES (?, ?, ?, ?, ?, ?)').run(
    f.id || f,
    gebruiker ? gebruiker.id : null,
    gebruiker ? gebruiker.naam : 'Systeem',
    actie,
    details,
    new Date().toISOString()
  );
}
function flash(url) {
  const ok = url.searchParams.get('ok');
  const fout = url.searchParams.get('fout');
  return `${ok ? `<div class="flash ok">${e(ok)}</div>` : ''}${fout ? `<div class="flash error">${e(fout)}</div>` : ''}`;
}
function tabs(actief, gebruiker) {
  const t = [
    ['/facturatie', 'Facturen', 'facturen', LEZEN],
    ['/facturatie/vrijgeven', 'Uren & ritten vrijgeven', 'vrijgeven', LEZEN],
    ['/facturatie/grootboek', 'Grootboek', 'grootboek', LEZEN],
    ['/facturatie/instellingen', 'Instellingen', 'instellingen', BEHEER],
  ].filter(([, , , n]) => kan(gebruiker, 'facturatie', n));
  return `<div class="tabs">${t.map(([h, l, k]) => `<a href="${h}" class="${k === actief ? 'active' : ''}">${l}</a>`).join('')}</div>`;
}

/** Btw-nummer normaliseren (hoofdletters, zonder spaties/punten); null als ongeldig. */
export function normaliseerBtw(w) {
  const t = String(w || '').toUpperCase().replace(/[\s.\-]/g, '');
  if (!t) return '';
  return /^[A-Z]{2}[0-9A-Z]{2,13}$/.test(t) ? t : null;
}

// ---------------------------------------------------------------- klant
export const BTW_REGELINGEN = [
  ['nl', 'Nederland – btw volgens grootboek (meestal 21%)'],
  ['verlegd', 'Btw verlegd (EU-ondernemer of verleggingsregeling)'],
  ['buitenland', 'Buiten de EU – 0%'],
];
function btwCodeVoorKlant(klant, standaard = 'hoog') {
  if (klant && klant.btw_regeling === 'verlegd') return 'verlegd';
  if (klant && klant.btw_regeling === 'buitenland') return 'nul';
  return standaard;
}
function klantVoorFactuur(f) {
  if (f.klant_snapshot) {
    try {
      return JSON.parse(f.klant_snapshot);
    } catch {
      /* val terug op de huidige gegevens */
    }
  }
  return adresAangevuld(db.prepare('SELECT * FROM klanten WHERE id = ?').get(f.klant_id)) || { naam: 'Onbekende klant' };
}

// XML (UBL) van een definitieve factuur, opnieuw opgebouwd (V58). Gegevens die
// in de vastgelegde klantgegevens ontbreken (KvK, btw, adres) worden aangevuld
// met de huidige klantgegevens, zodat een later ingevuld KvK-nummer ook in de
// XML van een bestaande factuur komt. Bedragen en regels blijven die van de factuur.
function klantAangevuld(f) {
  const vast = klantVoorFactuur(f) || {};
  const nu = db.prepare('SELECT * FROM klanten WHERE id = ?').get(f.klant_id) || {};
  const klant = { ...vast };
  for (const k of ['kvk_nummer', 'btw_nummer', 'factuur_email', 'email', 'land']) if (!klant[k] && nu[k]) klant[k] = nu[k];
  if (!klant.adres && !klant.postcode && !klant.plaats) Object.assign(klant, { adres: nu.adres, postcode: nu.postcode, plaats: nu.plaats });
  return klant;
}
// XML in de opbouw die Reeleezee zelf exporteert (V60): dit bestand kan in
// Reeleezee bij Inkomsten → Facturen worden geïmporteerd.
function reeleezeeXml(f) {
  return Buffer.from(maakReeleezeeXml({ f, klant: klantAangevuld(f), bedrijf: bedrijf(), regels: haalRegels(f.id) }));
}
function actueleUbl(f) {
  if (!f || !f.nummer || !f.pdf_bestand) return f && f.ubl_bestand ? fs.readFileSync(bestandPadVoor(f.ubl_bestand)) : null;
  const klant = klantAangevuld(f);
  const creditVan = f.credit_van_id ? haalFactuur(f.credit_van_id) : null;
  const pdf = fs.readFileSync(bestandPadVoor(f.pdf_bestand));
  const xml = Buffer.from(maakFactuurUbl({ f, klant, bedrijf: bedrijf(), regels: haalRegels(f.id), pdf, creditVanNummer: creditVan?.nummer || null }));
  if (f.ubl_bestand) {
    try {
      fs.writeFileSync(bestandPadVoor(f.ubl_bestand), xml, { mode: 0o600 });
    } catch {
      /* alleen bijwerken als het kan */
    }
  }
  return xml;
}

// Melding bij de XML-knop als Reeleezee de XML zal weigeren (V58).
function xmlWaarschuwing(f) {
  const vast = klantVoorFactuur(f) || {};
  const nu = db.prepare('SELECT kvk_nummer, land FROM klanten WHERE id = ?').get(f.klant_id) || {};
  const kvk = String(vast.kvk_nummer || nu.kvk_nummer || '').replace(/\D/g, '');
  if (landCode(vast.land || nu.land) !== 'NL' || kvk) return '';
  return `<div class="flash info" style="margin:10px 0 0">Let op: de e-factuur (UBL) mist het KvK-nummer van de klant; pakketten die e-facturen inlezen weigeren hem dan (regel BR-NL-10). De XML voor Reeleezee heeft dit niet nodig. Vul het KvK-nummer in bij <a href="/planner/klanten/${e(f.klant_id)}">de klant</a> en download de XML daarna opnieuw.</div>`;
}

// Datum, van–tot en pauze voor een uurregel op de factuur (V72).
const PAUZE_WOORD = { nl: 'pauze', de: 'Pause', en: 'break', fr: 'pause' };
const OVERTOCHT_WOORD = { nl: 'overtocht', de: 'Überfahrt', en: 'crossing', fr: 'traversée' };
function tijdenTekst(d, taal = 'nl') {
  if (!d || !d.start_tijd) return '';
  const tot = d.eind_tijd === '00:00' && (d.start_tijd !== '00:00' || Number(d.eind_dag) > 0) ? '24:00' : d.eind_tijd || '';
  const pauze = Math.round(Number(d.pauze) || 0);
  const pw = PAUZE_WOORD[taal] || PAUZE_WOORD.nl;
  return `${d.start_tijd}${tot ? `–${tot}` : ''}${Number(d.eind_dag) > 0 && tot !== '24:00' ? ' (+1)' : ''}${pauze ? `, ${pw} ${pauze} min` : ''}`;
}

// Tijden voor op de factuur, afgerond op kwartieren en kloppend met de gefactureerde uren:
// begin op het dichtstbijzijnde kwartier, pauze op een kwartier (minimaal 15 min),
// eind = begin + gefactureerde uren + pauze. (V111)
function tijdenAfgerondTekst(d, uren, taal = 'nl') {
  const m = String((d && d.start_tijd) || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return tijdenTekst(d, taal);
  const kwartier = (x) => Math.round(x / 15) * 15;
  const begin = kwartier(Number(m[1]) * 60 + Number(m[2]));
  const ruwePauze = Math.round(Number(d.pauze) || 0);
  const pauze = ruwePauze > 0 ? Math.max(15, kwartier(ruwePauze)) : 0;
  const ruweOvertocht = Math.round(Number(d.overtocht) || 0);
  const overtocht = ruweOvertocht > 0 ? Math.max(15, kwartier(ruweOvertocht)) : 0;
  const eind = begin + Math.round((Number(uren) || 0) * 60) + pauze + overtocht;
  const hhmm = (x) => `${String(Math.floor((x % 1440) / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
  const dagen = Math.floor(eind / 1440);
  const eindTekst = eind === 1440 ? '24:00' : `${hhmm(eind)}${dagen > 0 ? ` (+${dagen})` : ''}`;
  const pw = PAUZE_WOORD[taal] || PAUZE_WOORD.nl;
  const ow = OVERTOCHT_WOORD[taal] || OVERTOCHT_WOORD.nl;
  const duur = (m) => (m >= 60 ? `${Math.floor(m / 60)} u${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);
  return `${hhmm(begin % 1440)}–${eindTekst}${pauze ? `, ${pw} ${pauze} min` : ''}${overtocht ? `, ${ow} ${duur(overtocht)}` : ''}`;
}

// ---------------------------------------------------------------- bronnen → regels
// "Industrieweg 24A, 2921 LB Krimpen aan den IJssel" → "Krimpen aan den IJssel".
// "Dodewaard, Dodewaard" → "Dodewaard" (Google geeft bij een plaatsnaam soms de plaats twee keer).
function zonderDubbel(adres) {
  const delen = String(adres || '').split(',').map((d) => d.trim()).filter(Boolean);
  return delen.filter((d, i) => i === 0 || d.toLowerCase() !== delen[i - 1].toLowerCase()).join(', ');
}
function plaatsUitAdres(adres) {
  const delen = String(adres || '').split(',').map((d) => d.trim()).filter(Boolean);
  if (delen.length < 2) return String(adres || '');
  return delen[delen.length - 1].replace(/^\d{4}\s?[A-Z]{2}\s+/i, '') || String(adres || '');
}
// Ritregistratie (V14): vast bedrag = één regel; regie = per gereden dag
// uren × uurtarief (en eventueel km × km-tarief).
function geregistreerdeRitRegels(rit, klant, h) {
  const gbVervoer = grootboekOpNummer('8000');
  const gbUren = grootboekOpNummer('8020');
  const taal = taalCode(klant && klant.taal);
  const t = tekst(taal);
  const titel = `${t.rit} ${rit.ritnummer}${rit.naam ? ` – ${rit.naam}` : ''}`;
  // Laad- en losadres in de regel zelf (op een eigen regel in de omschrijving).
  const adressen = [rit.ophaal_adres ? `${t.laden}: ${zonderDubbel(rit.ophaal_adres)}` : '', rit.aflever_adres ? `${t.lossen}: ${zonderDubbel(rit.aflever_adres)}` : '']
    .filter(Boolean)
    .join('\n');
  const metAdressen = (oms) => (adressen ? `${oms}\n${adressen}` : oms);
  const regel = (datum, omschrijving, aantal, eenheid, prijs, gb) => ({
    datum,
    omschrijving,
    aantal: r2(aantal),
    eenheid,
    prijs: r2(prijs),
    btw_code: btwCodeVoorKlant(klant, gb ? gb.btw_code : 'hoog'),
    grootboek_id: gb ? gb.id : null,
    bron_type: 'rit',
    bron_id: rit.id,
  });
  if (rit.prijs_type !== 'regie') return [regel(rit.datum, metAdressen(titel), 1, 'rit', rit.klantprijs || 0, gbVervoer)];
  return [...regieRegels(rit, h, { titel, metAdressen, regel, gbVervoer, gbUren, taal, t }), ...kostenRegels(rit, regel)];
}
// Doorbelaste ritkosten (tol, veer, parkeren, ...) als eigen regels op de factuur (V113).
function kostenRegels(rit, regel) {
  const gbKosten = grootboekOpNummer('8030') || grootboekOpNummer('8000');
  return doorbelasteKosten(rit.id).map((c) =>
    regel(c.datum || rit.datum, `${KOSTEN_LABEL[c.soort] || 'Kosten'} – ${datumNl(c.datum || rit.datum)}${c.omschrijving ? ` – ${c.omschrijving}` : ''}`, 1, '', c.bedrag || 0, gbKosten)
  );
}
function regieRegels(rit, h, { titel, metAdressen, regel, gbVervoer, gbUren, taal, t }) {
  // Regie: per uur, per uur + km, per km of per pallet.
  const soort = regieSoort(rit);
  if (soort === 'pallet') return [regel(rit.datum, metAdressen(titel), rit.aantal_pallets || 0, 'pallet', rit.pallet_tarief || 0, gbVervoer)];
  const metUren = soort === 'uur' || soort === 'uur_km';
  const metKm = soort === 'km' || soort === 'uur_km';
  const delen = h && h.ritSegmenten ? h.ritSegmenten(rit.id) : [];
  if (!delen.length) return [metUren ? regel(rit.datum, metAdressen(titel), 0, 'uur', rit.uurtarief || 0, gbUren) : regel(rit.datum, metAdressen(titel), 0, 'km', rit.km_tarief || 0, gbVervoer)];
  const regels = [];
  for (const d of delen) {
    // Tijden afgerond op kwartieren; tussen haakjes de omschrijving van de rit (niet waar de chauffeur begon/stopte).
    const tijden = tijdenAfgerondTekst({ ...d, pauze: d.totalen ? d.totalen.pauzeMinuten : 0, overtocht: d.totalen ? d.totalen.overtochtMinuten : 0 }, d.uren, taal);
    // Omschrijving van de rit op een eigen regel, tussen datum/tijd en laden/lossen.
    const dag = `${t.rit} ${rit.ritnummer} – ${datumT(d.datum, taal)}${tijden ? ` ${tijden}` : ''}${rit.naam ? `\n${rit.naam}` : ''}`;
    if (metUren) regels.push(regel(d.datum, regels.length ? dag : metAdressen(dag), d.uren, 'uur', rit.uurtarief || 0, gbUren));
    if (metKm && (d.km || !metUren)) {
      const oms = metUren ? `${titel} – ${t.kilometers} ${datumT(d.datum, taal)}` : dag;
      regels.push(regel(d.datum, regels.length ? oms : metAdressen(oms), d.km, 'km', rit.km_tarief || 0, gbVervoer));
    }
  }
  return regels;
}
function ritRegels(rit, klant, h) {
  return ritRegelsBasis(rit, klant, h).map((l) => ({ referentie: rit.referentie || null, ...l }));
}
function ritRegelsBasis(rit, klant, h) {
  if (rit.soort === 'registratie') return geregistreerdeRitRegels(rit, klant, h);
  const gb = grootboekOpNummer('8000');
  const traject = `${plaatsUitAdres(rit.ophaal_adres)} → ${plaatsUitAdres(rit.aflever_adres)}${rit.afstand_km ? `, ${Math.round(rit.afstand_km)} km` : ''}`;
  return [
    {
      datum: rit.datum,
      omschrijving: `Rit ${rit.ritnummer || ''}${rit.naam ? ` – ${rit.naam}` : ''} (${traject})`.replace('Rit  ', 'Rit '),
      aantal: 1,
      eenheid: 'rit',
      prijs: r2(rit.klantprijs || 0),
      btw_code: btwCodeVoorKlant(klant, gb ? gb.btw_code : 'hoog'),
      grootboek_id: gb ? gb.id : null,
      bron_type: 'rit',
      bron_id: rit.id,
    },
  ];
}

/**
 * Regels voor een opdracht (uren van een werkdag), volgens de tariefafspraak.
 * info komt van server.js (opdrachtFactuurInfo): uren, km, pallets, tarief.
 */
function opdrachtRegels(info, klant) {
  const regels = [];
  const gbUren = grootboekOpNummer('8020');
  const gbVervoer = grootboekOpNummer('8000');
  const gbTol = grootboekOpNummer('8030');
  const traject = [info.start_plaats, info.eind_plaats].filter(Boolean);
  const wanneer = [datumNl(info.datum), tijdenTekst(info)].filter(Boolean).join(' ');
  const basis = `${wanneer ? `${wanneer} – ` : ''}${info.omschrijving ? `${info.omschrijving} – ` : ''}${info.chauffeur_naam || 'chauffeur'}${traject.length ? ` (${traject[0] === traject[1] ? traject[0] : traject.join(' → ')}${info.km ? `, ${Math.round(info.km)} km` : ''})` : ''}`;
  const t = info.tarief;
  const uren = r2(info.uren);
  const km = r2(info.km);
  const nieuw = (omschrijving, aantal, eenheid, prijs, gb) => ({
    datum: info.datum,
    omschrijving,
    aantal,
    eenheid,
    prijs: r2(prijs),
    btw_code: btwCodeVoorKlant(klant, gb ? gb.btw_code : 'hoog'),
    grootboek_id: gb ? gb.id : null,
    bron_type: 'opdracht',
    bron_id: info.id,
  });
  if (!t || !t.type) regels.push(nieuw(`Uren ${basis}`, uren, 'uur', 0, gbUren));
  else if (t.type === 'vast_per_rit') regels.push(nieuw(`${t.naam || 'Vaste prijs'} – ${basis}`, 1, 'rit', t.tarief_vast || 0, gbVervoer));
  else if (t.type === 'per_uur') regels.push(nieuw(`Uren ${basis}`, uren, 'uur', t.tarief_per_uur || 0, gbUren));
  else if (t.type === 'per_km') regels.push(nieuw(`Kilometers ${basis}`, km, 'km', t.tarief_per_km || 0, gbVervoer));
  else if (t.type === 'per_uur_en_km') {
    regels.push(nieuw(`Uren ${basis}`, uren, 'uur', t.tarief_per_uur || 0, gbUren));
    regels.push(nieuw(`Kilometers ${basis}`, km, 'km', t.tarief_per_km || 0, gbVervoer));
  } else if (t.type === 'per_pallet') regels.push(nieuw(`Pallets ${basis}`, info.pallets || 0, 'pallet', t.tarief_per_pallet || 0, gbVervoer));
  else regels.push(nieuw(`Uren ${basis}`, uren, 'uur', 0, gbUren));
  if (info.tolkosten > 0) regels.push(nieuw(`Tol – ${basis}`, 1, '', info.tolkosten, gbTol));
  return regels;
}

function regelBedrag(regels) {
  return r2(regels.reduce((s, r) => s + r2(r.aantal * r.prijs), 0));
}

// Klaar om te factureren, per klant uitgesplitst in de facturen die er
// komen (V32): elke rit een eigen factuur, elke groupage-zending een eigen
// factuur, en losse dagen (uren zonder rit) samen één verzamelfactuur.
function klaarItems(h) {
  const klanten = new Map(db.prepare('SELECT * FROM klanten').all().map((k) => [k.id, k]));
  const perKlant = new Map();
  const groep = (id) => {
    const sleutel = id || '';
    if (!perKlant.has(sleutel)) perKlant.set(sleutel, { klant_id: id || null, klant_naam: klanten.get(id)?.naam || 'Zonder klant', items: [], verzamel: null });
    return perKlant.get(sleutel);
  };
  const docTelling = (ritId, zendingId = null) =>
    db
      .prepare(`SELECT soort, COUNT(*) AS n FROM rit_documenten WHERE rit_id = ? ${zendingId ? 'AND (zending_id = ? OR zending_id IS NULL)' : ''} GROUP BY soort`)
      .all(...(zendingId ? [ritId, zendingId] : [ritId]));
  const ritten = db
    .prepare(
      `SELECT * FROM ritten WHERE factuur_status = 'vrijgegeven' AND status = 'afgerond' AND factuur_id IS NULL
       AND COALESCE(prijs_type, '') != 'groupage' ORDER BY datum, ritnummer`
    )
    .all();
  for (const r of ritten) {
    const klant = klanten.get(r.klant_id);
    const regels = ritRegels(r, klant, h);
    const g = groep(r.klant_id);
    const item = {
      soort: r.soort === 'registratie' ? 'rit' : 'oudeRit',
      titel: `Rit ${r.ritnummer}`,
      link: r.soort === 'registratie' ? `/rit/${r.id}` : '',
      rit_id: r.id,
      datum: r.datum,
      afgerond: r.afgerond_op,
      referentie: r.referentie,
      traject: [plaatsUitAdres(r.ophaal_adres), plaatsUitAdres(r.aflever_adres)].filter(Boolean).join(' → '),
      prijsSoort: r.prijs_type === 'regie' ? `Regie (${({ uur: 'per uur', uur_km: 'per uur + km', km: 'per km', pallet: 'per pallet' })[regieSoort(r)] || 'per uur'})` : 'Vast bedrag',
      docs: r.soort === 'registratie' ? docTelling(r.id) : [],
      regels,
      bedrag: regelBedrag(regels),
      zonderPrijs: regels.some((x) => !x.prijs || !x.aantal),
    };
    if (item.soort === 'oudeRit') {
      g.verzamel ||= { items: [], regels: [] };
      g.verzamel.items.push(item);
      g.verzamel.regels.push(...regels);
    } else g.items.push(item);
  }
  const zendingen = db
    .prepare(
      `SELECT z.*, r.ritnummer, r.datum, r.id AS rit_id FROM rit_zendingen z JOIN ritten r ON r.id = z.rit_id
       WHERE z.factuur_status = 'vrijgegeven' AND z.factuur_id IS NULL AND r.status = 'afgerond' ORDER BY r.datum, r.ritnummer, z.volgorde`
    )
    .all();
  // Zendingen van dezelfde klant op dezelfde rit: één factuur (V103).
  const zGroepen = new Map();
  for (const z of zendingen) {
    const k = `${z.klant_id || ''}|${z.rit_id}`;
    zGroepen.set(k, [...(zGroepen.get(k) || []), z]);
  }
  for (const zs of zGroepen.values()) {
    const z = zs[0];
    const regels = zs.map((x) => ({ datum: x.datum, omschrijving: `Zending${x.omschrijving ? ` – ${x.omschrijving}` : ''}${[plaatsUitAdres(x.laad_adres), plaatsUitAdres(x.los_adres)].filter(Boolean).length ? ` (${[plaatsUitAdres(x.laad_adres), plaatsUitAdres(x.los_adres)].filter(Boolean).join(' → ')})` : ''}`, aantal: 1, eenheid: 'zending', prijs: r2(x.prijs || 0) }));
    const docs = new Map();
    for (const x of zs) for (const d of docTelling(x.rit_id, x.id)) docs.set(d.soort, Math.max(docs.get(d.soort) || 0, d.n));
    const refs = [...new Set(zs.map((x) => x.referentie).filter(Boolean))];
    groep(z.klant_id).items.push({
      soort: 'zending',
      zending_id: zs.length === 1 ? z.id : null,
      zending_ids: zs.map((x) => x.id),
      zendingenApart: zs.length > 1 ? zs.map((x) => ({ id: x.id, tekst: `${x.omschrijving || 'Zending'}${x.referentie ? ` · ref. ${x.referentie}` : ''} · ${euro(x.prijs || 0)}` })) : null,
      titel: `Rit ${z.ritnummer} · ${zs.length === 1 ? 'zending' : `${zs.length} zendingen`}`,
      link: `/rit/${z.rit_id}#zendingen`,
      rit_id: z.rit_id,
      datum: z.datum,
      referentie: refs.join(', '),
      traject: zs.length === 1 ? [plaatsUitAdres(z.laad_adres), plaatsUitAdres(z.los_adres)].filter(Boolean).join(' → ') : '',
      prijsSoort: zs.length === 1 ? 'Groupage, vaste prijs' : `Groupage, ${zs.length} zendingen op één factuur`,
      docs: [...docs].map(([soort, n]) => ({ soort, n })),
      regels,
      bedrag: r2(regels.reduce((t, r) => t + r.prijs, 0)),
      zonderPrijs: regels.some((r) => !(r.prijs > 0)),
    });
  }
  const opdrachten = db
    .prepare(
      `SELECT o.id, o.klant_id FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id
       WHERE o.factuur_status = 'vrijgegeven' AND o.status = 'afgerond' AND o.rit_id IS NULL AND o.factuur_id IS NULL ORDER BY w.datum`
    )
    .all();
  for (const o of opdrachten) {
    const info = h.opdrachtFactuurInfo(o.id);
    if (!info) continue;
    const regels = opdrachtRegels(info, klanten.get(o.klant_id));
    const g = groep(o.klant_id);
    g.verzamel ||= { items: [], regels: [] };
    g.verzamel.items.push({
      soort: 'dag',
      id: o.id,
      datum: info.datum,
      chauffeur: info.chauffeur_naam,
      traject: [info.start_plaats, info.eind_plaats].filter(Boolean).join(' → '),
      uren: info.uren,
      km: info.km,
      tarief: info.tarief ? info.tarief.naam : '',
      regels,
      bedrag: regelBedrag(regels),
      zonderPrijs: regels.some((x) => !x.prijs),
    });
    g.verzamel.regels.push(...regels);
  }
  return [...perKlant.values()]
    .map((g) => {
      const v = g.verzamel;
      if (v) {
        v.bedrag = regelBedrag(v.regels);
        v.zonderPrijs = v.items.filter((x) => x.zonderPrijs).length;
      }
      const facturen = g.items.length + (v ? 1 : 0);
      const bedrag = r2(g.items.reduce((t, x) => t + x.bedrag, 0) + (v ? v.bedrag : 0));
      return { ...g, facturen, bedrag, zonderPrijs: g.items.filter((x) => x.zonderPrijs).length + (v ? v.zonderPrijs : 0) };
    })
    .sort((a, b) => a.klant_naam.localeCompare(b.klant_naam));
}

// ---------------------------------------------------------------- factuur opslaan
function haalFactuur(id) {
  return db
    .prepare(`SELECT f.*, k.naam AS klant_naam FROM facturen f LEFT JOIN klanten k ON k.id = f.klant_id WHERE f.id = ?`)
    .get(String(id || ''));
}
function haalRegels(factuurId) {
  return db
    .prepare(
      `SELECT r.*, g.nummer AS grootboek_nummer, g.naam AS grootboek_naam FROM factuurregels r
       LEFT JOIN grootboekrekeningen g ON g.id = r.grootboek_id WHERE r.factuur_id = ? ORDER BY r.volgorde, r.datum`
    )
    .all(factuurId);
}
function herberekenTotalen(factuurId) {
  const t = berekenTotalen(haalRegels(factuurId));
  db.prepare("UPDATE facturen SET bedrag_excl = ?, btw_bedrag = ?, bedrag_incl = ?, bijgewerkt_op = datetime('now') WHERE id = ?").run(t.excl, t.btw, t.incl, factuurId);
  return t;
}
const insRegel = () =>
  db.prepare(
    `INSERT INTO factuurregels (id, factuur_id, volgorde, datum, omschrijving, aantal, eenheid, prijs, btw_code, btw_percentage, bedrag_excl, grootboek_id, bron_type, bron_id, referentie)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
function voegRegelToe(factuurId, r, volgorde) {
  const code = BTW[r.btw_code] ? r.btw_code : 'hoog';
  insRegel().run(
    nieuweId(),
    factuurId,
    volgorde,
    r.datum || null,
    String(r.omschrijving || '').slice(0, 500) || 'Regel',
    r2(r.aantal),
    r.eenheid ? String(r.eenheid).slice(0, 20) : null,
    r2(r.prijs),
    code,
    BTW[code].pct,
    r2(r.aantal * r.prijs),
    r.grootboek_id || null,
    r.bron_type || null,
    r.bron_id || null,
    r.referentie ? String(r.referentie).trim().slice(0, 100) || null : null
  );
}
// Referentie per regel of op de voorkant (V104): één referentie → voorkant,
// meerdere verschillende → per regel.
function stelReferentieIn(factuurId) {
  const f = db.prepare('SELECT uw_referentie FROM facturen WHERE id = ?').get(factuurId);
  const refs = [...new Set(db.prepare('SELECT referentie FROM factuurregels WHERE factuur_id = ? AND referentie IS NOT NULL').all(factuurId).map((r) => r.referentie))];
  if (refs.length > 1) db.prepare("UPDATE facturen SET referentie_niveau = 'regel' WHERE id = ?").run(factuurId);
  else if (refs.length === 1 && !f.uw_referentie) db.prepare('UPDATE facturen SET uw_referentie = ? WHERE id = ?').run(refs[0], factuurId);
}
const BRON_TABEL = { rit: 'ritten', opdracht: 'opdrachten', zending: 'rit_zendingen' };
const bronTabel = (type) => BRON_TABEL[type] || 'opdrachten';
// Groupagerit volgt zijn zendingen: alles gefactureerd → rit gefactureerd.
function synchroniseerGroupage(zendingId) {
  const z = db.prepare('SELECT rit_id FROM rit_zendingen WHERE id = ?').get(zendingId);
  if (!z) return;
  const t = db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN factuur_id IS NOT NULL OR factuur_status = 'gefactureerd' THEN 1 ELSE 0 END) AS gef FROM rit_zendingen WHERE rit_id = ?").get(z.rit_id);
  if (t.n && t.gef === t.n) db.prepare("UPDATE ritten SET factuur_status = 'gefactureerd', gefactureerd = 1 WHERE id = ?").run(z.rit_id);
  else db.prepare("UPDATE ritten SET factuur_status = 'vrijgegeven', gefactureerd = 0 WHERE id = ? AND factuur_status = 'gefactureerd'").run(z.rit_id);
}
function zetBronStatus(type, id, status, factuurId = null) {
  db.prepare(`UPDATE ${bronTabel(type)} SET factuur_status = ?, factuur_id = ?, gefactureerd = ? WHERE id = ?`).run(status, factuurId, status === 'gefactureerd' ? 1 : 0, id);
  if (type === 'zending') synchroniseerGroupage(id);
}
/** Bron terug naar "vrijgegeven" als er geen regel meer naar verwijst. */
function bronVrijIndienLos(type, id, factuurId) {
  // Alleen als de rit/uren nog bij deze factuur horen en er op deze factuur geen regel meer naar verwijst.
  const nog = db.prepare('SELECT 1 FROM factuurregels WHERE factuur_id = ? AND bron_type = ? AND bron_id = ? LIMIT 1').get(factuurId, type, id);
  if (nog) return;
  db.prepare(`UPDATE ${bronTabel(type)} SET factuur_status = 'vrijgegeven', factuur_id = NULL, gefactureerd = 0 WHERE id = ? AND factuur_id = ?`).run(id, factuurId);
  if (type === 'zending') synchroniseerGroupage(id);
}

// ---- "Al gefactureerd": kies de factuur waar het al op staat (V116) ----
function buitenAppInfo(bron, id) {
  id = String(id || '');
  if (bron === 'rit') {
    const r = db.prepare("SELECT r.ritnummer, r.datum, r.naam, r.klant_id, k.naam AS klant FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id WHERE r.id = ? AND r.factuur_id IS NULL AND r.factuur_status = 'vrijgegeven'").get(id);
    return r && { bron, id, klantId: r.klant_id, klant: r.klant, titel: `Rit ${r.ritnummer}${r.naam ? ` – ${r.naam}` : ''} (${datumNl(r.datum)})` };
  }
  if (bron === 'zending') {
    const zids = id.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100);
    const z = zids.length ? db.prepare("SELECT z.klant_id, k.naam AS klant, r.ritnummer, r.datum FROM rit_zendingen z JOIN ritten r ON r.id = z.rit_id LEFT JOIN klanten k ON k.id = z.klant_id WHERE z.id = ? AND z.factuur_id IS NULL AND z.factuur_status = 'vrijgegeven'").get(zids[0]) : null;
    return z && { bron, id, klantId: z.klant_id, klant: z.klant, titel: `${zids.length > 1 ? `${zids.length} zendingen` : 'Zending'} op rit ${z.ritnummer} (${datumNl(z.datum)})` };
  }
  if (bron === 'opdracht') {
    const o = db.prepare("SELECT o.klant_id, k.naam AS klant, w.datum FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id LEFT JOIN klanten k ON k.id = o.klant_id WHERE o.id = ? AND o.factuur_id IS NULL AND o.factuur_status = 'vrijgegeven' AND o.rit_id IS NULL").get(id);
    return o && { bron, id, klantId: o.klant_id, klant: o.klant, titel: `Uren van ${datumNl(o.datum)}` };
  }
  if (bron === 'verzamel') {
    const k = db.prepare('SELECT id, naam FROM klanten WHERE id = ?').get(id);
    return k && { bron, id, klantId: k.id, klant: k.naam, titel: `Verzamelfactuur ${k.naam}` };
  }
  return null;
}
function pagBuitenApp(k, url) {
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 60);
  const alle = url.searchParams.get('alle') === '1' || !k.klantId;
  const voorwaarden = ["f.nummer IS NOT NULL", "f.soort = 'factuur'"];
  const args = [];
  if (!alle) {
    voorwaarden.push('f.klant_id = ?');
    args.push(k.klantId);
  }
  if (q) {
    voorwaarden.push("(f.nummer LIKE ? OR k.naam LIKE ? OR COALESCE(f.uw_referentie, '') LIKE ? OR COALESCE(f.klant_snapshot, '') LIKE ?)");
    args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const rijen = db
    .prepare(`SELECT f.*, k.naam AS klant_naam FROM facturen f LEFT JOIN klanten k ON k.id = f.klant_id WHERE ${voorwaarden.join(' AND ')} ORDER BY f.factuurdatum DESC, f.nummer DESC LIMIT 200`)
    .all(...args);
  const naam = (f) => f.klant_naam || (() => { try { return JSON.parse(f.klant_snapshot || '{}').naam || ''; } catch { return ''; } })();
  const basis = `/facturatie/buiten-app?bron=${encodeURIComponent(k.bron)}&id=${encodeURIComponent(k.id)}`;
  const verborgen = `<input type="hidden" name="bron" value="${e(k.bron)}"><input type="hidden" name="id" value="${e(k.id)}">`;
  return `<div class="pagehead"><div><h1>Al gefactureerd</h1><p>${e(k.titel)}${k.klant ? ` · ${e(k.klant)}` : ''}</p></div><div class="actions"><a class="btn ghost" href="/facturatie?tab=klaar">Terug</a></div></div>
${flash(url)}
<section class="card">
  <div class="card-head"><h2>Op welke factuur staat dit?</h2></div>
  <form method="get" action="/facturatie/buiten-app" class="form vrij"><input type="hidden" name="bron" value="${e(k.bron)}"><input type="hidden" name="id" value="${e(k.id)}">${alle ? '<input type="hidden" name="alle" value="1">' : ''}
    <div class="fgrid"><label class="f breed">Zoeken<input type="search" name="q" value="${e(q)}" placeholder="Factuurnummer, klant of referentie"></label></div>
    <div class="actions"><button class="btn">Zoeken</button>${k.klantId ? (alle ? `<a class="btn ghost" href="${e(basis)}">Alleen facturen van ${e(k.klant || 'deze klant')}</a>` : `<a class="btn ghost" href="${e(basis)}&amp;alle=1">Alle facturen tonen</a>`) : ''}</div>
  </form>
  ${
    rijen.length
      ? `<div class="tablewrap"><table class="table"><thead><tr><th>Factuur</th><th>Datum</th><th>Klant</th><th>Uw referentie</th><th class="num">Bedrag</th><th></th></tr></thead><tbody>${rijen
          .map(
            (f) => `<tr><td><a href="/facturatie/${e(f.id)}" target="_blank" rel="noopener"><b>${e(f.nummer)}</b></a>${f.herkomst === 'reeleezee' ? ' <span class="badge b-blue">Reeleezee</span>' : ''}</td><td>${datumNl(f.factuurdatum)}</td><td>${e(naam(f))}</td><td>${e(f.uw_referentie || '')}</td><td class="num">${euro(f.bedrag_incl)}</td>
            <td><form method="post" action="/facturatie/buiten-app" class="inline-form">${verborgen}<input type="hidden" name="factuur_id" value="${e(f.id)}"><button class="btn primary sm" data-confirm="${e(k.titel)} koppelen aan factuur ${e(f.nummer)} en op gefactureerd zetten?">Kies</button></form></td></tr>`
          )
          .join('')}</tbody></table></div>${rijen.length === 200 ? '<p class="hint">Alleen de 200 nieuwste worden getoond; zoek om verder te filteren.</p>' : ''}`
      : `<div class="empty small">Geen facturen gevonden${alle ? '' : ` voor ${e(k.klant || 'deze klant')}`}. ${k.klantId && !alle ? `<a href="${e(basis)}&amp;alle=1">Zoek in alle facturen</a>.` : ''}</div>`
  }
</section>
<section class="card">
  <div class="card-head"><h2>Staat niet in de app?</h2></div>
  <p class="muted small">Is het gefactureerd buiten de app om en staat die factuur hier niet tussen, zet het dan op gefactureerd zonder factuur.</p>
  <form method="post" action="/facturatie/buiten-app" class="form vrij">${verborgen}<button class="btn" data-confirm="${e(k.titel)} op gefactureerd zetten zonder factuur te koppelen?">${icoon('check')}Op gefactureerd zetten zonder factuur</button></form>
</section>`;
}

function maakConcept({ klantId, gebruiker, soort = 'factuur', creditVanId = null, bronnenVrijgeven = 0 }) {
  const klant = db.prepare('SELECT * FROM klanten WHERE id = ?').get(klantId);
  const id = nieuweId();
  db.prepare(
    `INSERT INTO facturen (id, soort, credit_van_id, credit_bronnen_vrijgeven, klant_id, status, betaaltermijn, aangemaakt_door, taal)
     VALUES (?, ?, ?, ?, ?, 'concept', ?, ?, ?)`
  ).run(id, soort, creditVanId, bronnenVrijgeven ? 1 : 0, klantId, Number(klant?.betaaltermijn) || Number(inst('betaaltermijn')) || 30, gebruiker.id, taalCode(klant?.taal));
  return id;
}

// Vanaf V16: elke geregistreerde rit krijgt een eigen factuur (met de
// referentie van de klant bovenaan). Oude geplande ritten en losse uren gaan
// zoals voorheen samen op één verzamelfactuur. Geeft de nieuwe ids terug.
function factuurVoorRit(rit, klant, gebruiker, h) {
  const id = maakConcept({ klantId: klant.id, gebruiker });
  const t = tekst(klant.taal);
  db.prepare('UPDATE facturen SET uw_referentie = ?, onze_referentie = ? WHERE id = ?').run(rit.referentie || null, `${t.rit} ${rit.ritnummer}`, id);
  ritRegels(rit, klant, h).forEach((r, i) => voegRegelToe(id, r, i));
  zetBronStatus('rit', rit.id, 'gefactureerd', id);
  herberekenTotalen(id);
  log(id, gebruiker, 'Concept gemaakt', `Rit ${rit.ritnummer}`);
  return id;
}
/** Regels van één rit in een conceptfactuur opnieuw opbouwen (bijv. na het wijzigen van ritkosten). */
export function vernieuwRitInConcept(ritId, h) {
  const rit = db.prepare('SELECT * FROM ritten WHERE id = ?').get(ritId);
  if (!rit || !rit.factuur_id) return false;
  const f = haalFactuur(rit.factuur_id);
  if (!f || f.nummer || f.status !== 'concept') return false;
  const klant = db.prepare('SELECT * FROM klanten WHERE id = ?').get(f.klant_id);
  const oud = db.prepare("SELECT MIN(volgorde) AS v, MAX(referentie) AS ref FROM factuurregels WHERE factuur_id = ? AND bron_type = 'rit' AND bron_id = ?").get(f.id, rit.id);
  db.prepare("DELETE FROM factuurregels WHERE factuur_id = ? AND bron_type = 'rit' AND bron_id = ?").run(f.id, rit.id);
  const start = oud && oud.v !== null ? oud.v : db.prepare('SELECT COALESCE(MAX(volgorde), -1) + 1 AS v FROM factuurregels WHERE factuur_id = ?').get(f.id).v;
  const nieuw = ritRegels(rit, klant, h);
  db.prepare('UPDATE factuurregels SET volgorde = volgorde + ? WHERE factuur_id = ? AND volgorde >= ?').run(nieuw.length, f.id, start);
  nieuw.forEach((r, i) => voegRegelToe(f.id, { ...r, referentie: r.referentie ?? oud?.ref ?? null }, start + i));
  herberekenTotalen(f.id);
  log(f.id, null, 'Ritregels bijgewerkt', `Rit ${rit.ritnummer} (kosten gewijzigd)`);
  return true;
}
// Groupage (V22, V103): alle zendingen van dezelfde klant op één rit komen
// samen op één factuur, met per zending een eigen regel.
function factuurVoorZending(z, klant, gebruiker) {
  return factuurVoorZendingen([z], klant, gebruiker);
}
function factuurVoorZendingen(zs, klant, gebruiker) {
  const rit = db.prepare('SELECT * FROM ritten WHERE id = ?').get(zs[0].rit_id);
  const t = tekst(klant.taal);
  const id = maakConcept({ klantId: klant.id, gebruiker });
  const refs = [...new Set(zs.map((z) => String(z.referentie || '').trim()).filter(Boolean))];
  db.prepare('UPDATE facturen SET uw_referentie = ?, onze_referentie = ? WHERE id = ?').run(refs.join(', ').slice(0, 200) || null, `${t.rit} ${rit.ritnummer}`, id);
  const gb = grootboekOpNummer('8000');
  zs.forEach((z, i) => {
  const delen = [
    `${t.rit} ${rit.ritnummer}${z.omschrijving ? ` – ${z.omschrijving}` : ''}${z.pallets ? ` (${String(z.pallets).replace('.', ',')} ${Number(z.pallets) === 1 ? t.eenheden.pallet : { nl: 'pallets', de: 'Paletten', en: 'pallets', fr: 'palettes' }[taalCode(klant.taal)]})` : ''}`,
    z.laad_adres ? `${t.laden}: ${zonderDubbel(z.laad_adres)}` : '',
    z.los_adres ? `${t.lossen}: ${zonderDubbel(z.los_adres)}` : '',
  ].filter(Boolean);
  voegRegelToe(
    id,
    {
      datum: rit.datum,
      omschrijving: delen.join('\n'),
      aantal: 1,
      eenheid: 'zending',
      prijs: r2(z.prijs || 0),
      btw_code: btwCodeVoorKlant(klant, gb ? gb.btw_code : 'hoog'),
      grootboek_id: gb ? gb.id : null,
      bron_type: 'zending',
      bron_id: z.id,
      referentie: z.referentie || null,
    },
    i
  );
  zetBronStatus('zending', z.id, 'gefactureerd', id);
  });
  herberekenTotalen(id);
  stelReferentieIn(id);
  log(id, gebruiker, 'Concept gemaakt', `Rit ${rit.ritnummer}, ${zs.length === 1 ? 'zending' : `${zs.length} zendingen`} ${klant.naam}`);
  return id;
}
function factuurVanVrijgegeven(klantId, gebruiker, h, { alleenRitId = null, alleenVerzamel = false, alleenZendingId = null } = {}) {
  const klant = db.prepare('SELECT * FROM klanten WHERE id = ?').get(klantId);
  if (!klant) throw new Error('Klant niet gevonden.');
  let ritten = db
    .prepare("SELECT * FROM ritten WHERE klant_id = ? AND factuur_status = 'vrijgegeven' AND status = 'afgerond' AND COALESCE(prijs_type, '') != 'groupage' ORDER BY datum, ritnummer")
    .all(klantId);
  let zendingen = db
    .prepare(
      `SELECT z.* FROM rit_zendingen z JOIN ritten r ON r.id = z.rit_id
       WHERE z.klant_id = ? AND z.factuur_status = 'vrijgegeven' AND z.factuur_id IS NULL AND r.status = 'afgerond' ORDER BY r.datum, r.ritnummer, z.volgorde`
    )
    .all(klantId);
  let opdrachten = db.prepare("SELECT id FROM opdrachten WHERE klant_id = ? AND factuur_status = 'vrijgegeven' AND status = 'afgerond' AND rit_id IS NULL").all(klantId);
  if (alleenRitId) {
    ritten = ritten.filter((r) => r.id === alleenRitId && r.soort === 'registratie');
    zendingen = zendingen.filter((z) => z.rit_id === alleenRitId && (!alleenZendingId || z.id === alleenZendingId));
    opdrachten = [];
  }
  if (alleenVerzamel) {
    ritten = ritten.filter((r) => r.soort !== 'registratie');
    zendingen = [];
  }
  if (!ritten.length && !opdrachten.length && !zendingen.length) throw new Error(alleenRitId ? 'Deze rit staat niet (meer) klaar voor facturatie.' : 'Er staat voor deze klant niets klaar om te factureren.');
  const perRit = ritten.filter((r) => r.soort === 'registratie');
  const verzamelRitten = ritten.filter((r) => r.soort !== 'registratie');
  const ids = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of perRit) ids.push(factuurVoorRit(r, klant, gebruiker, h));
    const perRitZ = new Map();
    for (const z of zendingen) perRitZ.set(z.rit_id, [...(perRitZ.get(z.rit_id) || []), z]);
    for (const zs of perRitZ.values()) ids.push(factuurVoorZendingen(zs, klant, gebruiker));
    if (verzamelRitten.length || opdrachten.length) {
      const id = maakConcept({ klantId, gebruiker });
      const regels = [];
      for (const r of verzamelRitten) regels.push(...ritRegels(r, klant, h));
      for (const o of opdrachten) regels.push(...opdrachtRegels(h.opdrachtFactuurInfo(o.id), klant));
      regels.sort((a, b) => String(a.datum || '').localeCompare(String(b.datum || '')));
      regels.forEach((r, i) => voegRegelToe(id, r, i));
      for (const r of verzamelRitten) zetBronStatus('rit', r.id, 'gefactureerd', id);
      for (const o of opdrachten) zetBronStatus('opdracht', o.id, 'gefactureerd', id);
      herberekenTotalen(id);
      stelReferentieIn(id);
      log(id, gebruiker, 'Concept gemaakt', `${verzamelRitten.length} rit(ten), ${opdrachten.length} dag(en) uren`);
      ids.push(id);
    }
    db.exec('COMMIT');
    return ids;
  } catch (fout) {
    db.exec('ROLLBACK');
    throw fout;
  }
}

function wisConcept(f, gebruiker) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const bronnen = db.prepare('SELECT DISTINCT bron_type, bron_id FROM factuurregels WHERE factuur_id = ? AND bron_id IS NOT NULL').all(f.id);
    const weg = db.prepare("DELETE FROM facturen WHERE id = ? AND status = 'concept' AND nummer IS NULL AND verzenden_bezig = 0").run(f.id).changes;
    if (!weg) throw new Error('Deze factuur is geen concept meer en kan niet worden verwijderd.');
    for (const b of bronnen) bronVrijIndienLos(b.bron_type, b.bron_id, f.id);
    db.exec('COMMIT');
  } catch (fout) {
    db.exec('ROLLBACK');
    throw fout;
  }
  logActie(gebruiker, 'Conceptfactuur verwijderd', 'factuur', f.id, f.klant_naam || '');
}

// ---------------------------------------------------------------- definitief maken & versturen
function ontbrekendeGegevens(f, klant) {
  const b = bedrijf();
  const mist = [];
  if (!b.naam) mist.push('bedrijfsnaam');
  if (!b.adres || !b.plaats || !b.postcode) mist.push('bedrijfsadres (straat, postcode, plaats)');
  if (!b.kvk) mist.push('KvK-nummer');
  if (!b.btw) mist.push('btw-nummer');
  if (!b.iban) mist.push('IBAN');
  const regels = haalRegels(f.id);
  if (!regels.length) mist.push('factuurregels');
  if (!klant || !klant.naam) mist.push('klant');
  if (klant && !splitsAdressen(klant.factuur_email || klant.email).length) mist.push('e-mailadres van de klant (Klanten → factuurgegevens)');
  if (klant && (!klant.adres || !klant.plaats || (!klant.postcode && (klant.land || 'NL') === 'NL'))) mist.push('adres van de klant (straat, postcode, plaats)');
  if (klant && regels.some((r) => r.btw_code === 'verlegd') && !klant.btw_nummer) mist.push('btw-nummer van de klant (verplicht bij btw verlegd)');
  const zonderPrijs = regels.filter((r) => !Number(r.prijs) || !Number(r.aantal)).length;
  if (zonderPrijs) mist.push(`prijs of aantal bij ${zonderPrijs} regel(s) (nu € 0)`);
  if (regels.length && f.soort !== 'credit' && berekenTotalen(regels).incl < 0) mist.push('positief totaal (gebruik een creditfactuur voor een negatief bedrag)');
  return mist;
}

function volgendNummer(jaar) {
  const rij = db
    .prepare("SELECT MAX(CAST(substr(nummer, 5) AS INTEGER)) AS n FROM facturen WHERE nummer LIKE ? AND length(nummer) >= 8")
    .get(`${jaar}%`);
  let volgend = (rij && rij.n ? rij.n : 0) + 1;
  const start = parseInt(appInstelling(`fact_startnummer_${jaar}`) || '0', 10);
  if (start > volgend) volgend = start;
  return `${jaar}${String(volgend).padStart(4, '0')}`;
}

// Eenvoudige zip (zonder compressie) voor de XML-export.
function maakZip(bestanden) {
  const delen = [];
  const centraal = [];
  let offset = 0;
  const d = new Date();
  const tijd = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const datum = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const b of bestanden) {
    const naam = Buffer.from(b.naam, 'utf8');
    const crc = zlib.crc32(b.data);
    const lokaal = Buffer.alloc(30);
    lokaal.writeUInt32LE(0x04034b50, 0);
    lokaal.writeUInt16LE(20, 4);
    lokaal.writeUInt16LE(0x0800, 6);
    lokaal.writeUInt16LE(0, 8);
    lokaal.writeUInt16LE(tijd, 10);
    lokaal.writeUInt16LE(datum, 12);
    lokaal.writeUInt32LE(crc, 14);
    lokaal.writeUInt32LE(b.data.length, 18);
    lokaal.writeUInt32LE(b.data.length, 22);
    lokaal.writeUInt16LE(naam.length, 26);
    lokaal.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(tijd, 12);
    c.writeUInt16LE(datum, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(b.data.length, 20);
    c.writeUInt32LE(b.data.length, 24);
    c.writeUInt16LE(naam.length, 28);
    c.writeUInt32LE(offset, 42);
    delen.push(lokaal, naam, b.data);
    centraal.push(c, naam);
    offset += 30 + naam.length + b.data.length;
  }
  const cd = Buffer.concat(centraal);
  const eind = Buffer.alloc(22);
  eind.writeUInt32LE(0x06054b50, 0);
  eind.writeUInt16LE(bestanden.length, 8);
  eind.writeUInt16LE(bestanden.length, 10);
  eind.writeUInt32LE(cd.length, 12);
  eind.writeUInt32LE(offset, 16);
  return Buffer.concat([...delen, cd, eind]);
}

function bestandPadVoor(relatief) {
  const vol = path.normalize(path.join(FACTUREN_DIR, String(relatief || '')));
  if (!vol.startsWith(FACTUREN_DIR + path.sep)) throw new Error('Ongeldig pad.');
  return vol;
}

/** Nummer toekennen, PDF en UBL maken en bewaren. Idempotent: een al definitieve factuur blijft gelijk. */
// ---- Nooit meer crediteren dan gefactureerd (V110) ----
/** Hoeveel er van een factuur al definitief gecrediteerd is (positief bedrag, incl. btw). */
function alGecrediteerd(factuurId, behalveId = null) {
  const r = db
    .prepare("SELECT COALESCE(SUM(bedrag_incl), 0) AS som FROM facturen WHERE credit_van_id = ? AND soort = 'credit' AND nummer IS NOT NULL AND id != COALESCE(?, '')")
    .get(factuurId, behalveId);
  return Math.round(-Number(r.som || 0) * 100) / 100;
}
function creditRuimte(orig) {
  return Math.round((Number(orig.bedrag_incl) - alGecrediteerd(orig.id)) * 100) / 100;
}
/** Gooit een fout als deze creditfactuur (samen met eerdere credits) meer crediteert dan de originele factuur. */
function creditControle(c) {
  if (c.soort !== 'credit') return;
  if (!c.credit_van_id) throw new Error('Deze creditfactuur hoort niet (meer) bij een factuur.');
  const orig = haalFactuur(c.credit_van_id);
  if (!orig || !orig.nummer || orig.soort !== 'factuur') throw new Error('De oorspronkelijke factuur is niet (meer) definitief.');
  const regels = haalRegels(c.id);
  const deze = -berekenTotalen(regels).incl;
  if (!(deze > 0.004)) throw new Error('Een creditfactuur moet een negatief totaal hebben.');
  const eerder = alGecrediteerd(orig.id, c.id);
  if (eerder + deze > Number(orig.bedrag_incl) + 0.01)
    throw new Error(
      eerder > 0.004
        ? `Factuur ${orig.nummer} (${euro(orig.bedrag_incl)}) is al voor ${euro(eerder)} gecrediteerd. Je kunt nog maximaal ${euro(Math.max(0, orig.bedrag_incl - eerder))} crediteren; deze credit is ${euro(deze)}.`
        : `Deze credit (${euro(deze)}) is hoger dan factuur ${orig.nummer} (${euro(orig.bedrag_incl)}).`
    );
  // Per rit/uur/zending: niet vaker crediteren dan gefactureerd.
  const perBron = db
    .prepare(
      `SELECT r.bron_type, r.bron_id, ROUND(SUM(r.bedrag_excl), 2) AS saldo, SUM(CASE WHEN r.factuur_id = ? THEN 1 ELSE 0 END) AS orig
       FROM factuurregels r JOIN facturen f ON f.id = r.factuur_id
       WHERE r.bron_id IS NOT NULL AND (r.factuur_id IN (?, ?) OR (f.credit_van_id = ? AND f.nummer IS NOT NULL))
       GROUP BY r.bron_type, r.bron_id`
    )
    .all(orig.id, orig.id, c.id, orig.id);
  const teVeel = perBron.filter((b) => (b.orig > 0 && b.saldo < -0.01) || (!b.orig && Math.abs(b.saldo) > 0.004));
  if (teVeel.length) throw new Error(`Een of meer ritten/uren op deze credit zijn al gecrediteerd of staan niet op factuur ${orig.nummer}. Haal die regels van de credit af.`);
}

function maakDefinitief(f, gebruiker) {
  if (f.nummer) return haalFactuur(f.id);
  const klant = adresAangevuld(db.prepare('SELECT * FROM klanten WHERE id = ?').get(f.klant_id));
  const mist = ontbrekendeGegevens(f, klant);
  if (mist.length) throw new Error(`Nog niet compleet: ${mist.join(', ')}.`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const vers = haalFactuur(f.id);
    if (vers.nummer) {
      db.exec('COMMIT');
      return vers;
    }
    creditControle(vers);
    const datum = huidigeDatum();
    const nummer = volgendNummer(datum.slice(0, 4));
    const verval = plusDagen(datum, Number(vers.betaaltermijn) || 30);
    const snapshot = JSON.stringify({
      naam: klant.naam,
      tav: klant.tav,
      adres: klant.adres,
      postcode: klant.postcode,
      plaats: klant.plaats,
      land: klant.land || 'NL',
      email: klant.email,
      factuur_email: klant.factuur_email,
      kvk_nummer: klant.kvk_nummer,
      btw_nummer: klant.btw_nummer,
      btw_regeling: klant.btw_regeling,
    });
    db.prepare(
      `UPDATE facturen SET nummer = ?, factuurdatum = ?, vervaldatum = ?, klant_snapshot = ?, status = 'definitief', bijgewerkt_op = datetime('now') WHERE id = ?`
    ).run(nummer, datum, verval, snapshot, f.id);
    const def = haalFactuur(f.id);
    const regels = haalRegels(f.id);
    const creditVan = def.credit_van_id ? haalFactuur(def.credit_van_id) : null;
    const pdf = maakFactuurPdf({ f: def, klant: JSON.parse(snapshot), bedrijf: bedrijf(), regels, creditVanNummer: creditVan?.nummer || null });
    const ubl = maakFactuurUbl({ f: def, klant: JSON.parse(snapshot), bedrijf: bedrijf(), regels, pdf, creditVanNummer: creditVan?.nummer || null });
    const map = path.join(FACTUREN_DIR, nummer.slice(0, 4));
    fs.mkdirSync(map, { recursive: true });
    fs.writeFileSync(path.join(map, `${nummer}.pdf`), pdf, { mode: 0o600 });
    fs.writeFileSync(path.join(map, `${nummer}.xml`), ubl, { mode: 0o600 });
    const t = berekenTotalen(regels);
    db.prepare('UPDATE facturen SET pdf_bestand = ?, ubl_bestand = ?, bedrag_excl = ?, btw_bedrag = ?, bedrag_incl = ? WHERE id = ?').run(
      `${nummer.slice(0, 4)}/${nummer}.pdf`,
      `${nummer.slice(0, 4)}/${nummer}.xml`,
      t.excl,
      t.btw,
      t.incl,
      f.id
    );
    // Creditfactuur: ritten/uren van de oorspronkelijke factuur weer vrijgeven (als zo gekozen).
    // Alleen ritten/uren die per saldo volledig gecrediteerd zijn (originele
    // regels + alle definitieve credits daarop = 0) en nog bij de originele
    // factuur horen, gaan terug naar "vrijgegeven".
    if (def.soort === 'credit' && def.credit_bronnen_vrijgeven && def.credit_van_id) {
      const saldo = db.prepare(
        `SELECT r.bron_type, r.bron_id, ROUND(SUM(r.bedrag_excl), 2) AS saldo, SUM(CASE WHEN r.factuur_id = ? THEN 1 ELSE 0 END) AS orig
         FROM factuurregels r JOIN facturen f ON f.id = r.factuur_id
         WHERE r.bron_id IS NOT NULL AND (r.factuur_id = ? OR (f.credit_van_id = ? AND f.nummer IS NOT NULL))
         GROUP BY r.bron_type, r.bron_id`
      ).all(def.credit_van_id, def.credit_van_id, def.credit_van_id);
      for (const b of saldo) {
        if (b.orig > 0 && Math.abs(b.saldo) < 0.005) {
          db.prepare(`UPDATE ${bronTabel(b.bron_type)} SET factuur_status = 'vrijgegeven', factuur_id = NULL, gefactureerd = 0 WHERE id = ? AND factuur_id = ?`).run(b.bron_id, def.credit_van_id);
          if (b.bron_type === 'zending') synchroniseerGroupage(b.bron_id);
        }
      }
    }
    log(f.id, gebruiker, 'Definitief gemaakt', `Nummer ${nummer}`);
    db.exec('COMMIT');
    logActie(gebruiker, `${def.soort === 'credit' ? 'Creditfactuur' : 'Factuur'} ${nummer} definitief`, 'factuur', f.id, `${klant.naam} – ${euro(t.incl)}`);
    return haalFactuur(f.id);
  } catch (fout) {
    db.exec('ROLLBACK');
    throw fout;
  }
}

// Onderwerp en tekst van de factuurmail in de taal van de factuur. Nederlands
// komt uit Facturatie → Instellingen, de andere talen uit src/talen.js.
function mailSjabloon(f) {
  const credit = f.soort === 'credit';
  const taal = taalCode(f.taal);
  if (taal === 'nl') return { onderwerp: inst(credit ? 'credit_onderwerp' : 'mail_onderwerp'), tekst: inst(credit ? 'credit_tekst' : 'mail_tekst') };
  const t = tekst(taal);
  return { onderwerp: credit ? t.creditOnderwerp : t.mailOnderwerp, tekst: credit ? t.creditTekst : t.mailTekst };
}
function vulIn(sjabloon, f, klant) {
  return String(sjabloon || '')
    .replaceAll('{nummer}', f.nummer || '')
    .replaceAll('{bedrijf}', inst('bedrijf_naam'))
    .replaceAll('{klant}', klant.naam || '')
    .replaceAll('{bedrag}', euro(Math.abs(f.bedrag_incl)))
    .replaceAll('{vervaldatum}', datumNl(f.vervaldatum));
}

async function verstuur(f, gebruiker) {
  // Atomair "pakken": een dubbelklik of twee goedkeurders tegelijk versturen nooit twee keer.
  const claim = db
    .prepare("UPDATE facturen SET verzenden_bezig = 1 WHERE id = ? AND verzenden_bezig = 0 AND status IN ('concept', 'ter_goedkeuring', 'definitief')")
    .run(f.id).changes;
  if (!claim) throw new Error('Deze factuur wordt al verstuurd of is al verstuurd.');
  try {
    return await verstuurBinnenClaim(f, gebruiker);
  } finally {
    db.prepare('UPDATE facturen SET verzenden_bezig = 0 WHERE id = ?').run(f.id);
  }
}

/**
 * Factuur opnieuw naar alleen de klant mailen (geen Reeleezee-inbox, geen API,
 * nummer en status blijven). Werkt ook voor facturen uit Reeleezee: die gaan
 * met de PDF van Reeleezee.
 */
async function stuurNaarKlantOpnieuw(f, gebruiker, { naar = [], cc = false } = {}) {
  if (!naar.length) return { ok: false, fout: 'Vul een geldig e-mailadres in.' };
  if (naar.length > 10) return { ok: false, fout: 'Maximaal 10 adressen.' };
  let pdf = null;
  if (f.pdf_bestand) {
    try {
      pdf = fs.readFileSync(bestandPadVoor(f.pdf_bestand));
    } catch {
      pdf = null;
    }
  }
  if (!pdf && f.herkomst === 'reeleezee' && f.rlz_id && rlz.rlzIngesteld()) {
    pdf = await rlzPdfVoor(f.rlz_id).catch(() => null);
    if (pdf) db.prepare('UPDATE facturen SET pdf_bestand = ? WHERE id = ?').run(bewaarPdf(f.nummer, pdf), f.id);
  }
  if (!pdf) return { ok: false, fout: 'De PDF van deze factuur is niet beschikbaar.' };
  const klant = klantVoorFactuur(f);
  const bijlagen = [{ naam: `${f.nummer}.pdf`, type: 'application/pdf', data: pdf }];
  if (f.herkomst !== 'reeleezee') {
    try {
      bijlagen.push({ naam: `${f.nummer}.xml`, type: 'application/xml', data: actueleUbl(f) });
    } catch {
      /* zonder XML */
    }
  }
  const sjabloon = mailSjabloon(f);
  const res = await verstuurMailMetBijlagen({
    van: inst('afzender'),
    naar,
    cc: cc ? splitsAdressen(inst('vaste_cc')) : [],
    onderwerp: vulIn(sjabloon.onderwerp, f, klant),
    tekst: vulIn(sjabloon.tekst, f, klant),
    html: zakelijkeMailHtml(vulIn(sjabloon.tekst, f, klant), { afzenderNaam: inst('bedrijf_naam') || undefined, afdeling: tekst(f.taal).afdeling }),
    bijlagen,
  });
  if (!res.ok) {
    log(f, gebruiker, 'Opnieuw naar klant mislukt', res.fout || '');
    return { ok: false, fout: `Versturen mislukt: ${res.fout || 'onbekende fout'}` };
  }
  if (f.status === 'definitief') db.prepare("UPDATE facturen SET status = 'verstuurd', verstuurd_op = ?, verstuurd_naar = ?, verzendfout = NULL WHERE id = ?").run(new Date().toISOString(), naar.join(', '), f.id);
  log(f, gebruiker, res.testmodus ? 'Opnieuw naar klant (testmodus)' : 'Opnieuw naar klant verstuurd', naar.join(', '));
  return { ok: true, naar, testmodus: res.testmodus };
}

async function verstuurBinnenClaim(f, gebruiker) {
  const def = maakDefinitief(f, gebruiker);
  const klant = klantVoorFactuur(def);
  const pdf = fs.readFileSync(bestandPadVoor(def.pdf_bestand));
  const ubl = actueleUbl(def);
  const bijlagen = [
    { naam: `${def.nummer}.pdf`, type: 'application/pdf', data: pdf },
    { naam: `${def.nummer}.xml`, type: 'application/xml', data: ubl },
  ];
  const credit = def.soort === 'credit';
  const naar = splitsAdressen(klant.factuur_email || klant.email);
  const res = await verstuurMailMetBijlagen({
    van: inst('afzender'),
    naar,
    cc: splitsAdressen(inst('vaste_cc')),
    onderwerp: vulIn(mailSjabloon(def).onderwerp, def, klant),
    tekst: vulIn(mailSjabloon(def).tekst, def, klant),
    html: zakelijkeMailHtml(vulIn(mailSjabloon(def).tekst, def, klant), { afzenderNaam: inst('bedrijf_naam') || undefined, afdeling: tekst(def.taal).afdeling }),
    bijlagen,
  });
  if (!res.ok) {
    db.prepare("UPDATE facturen SET verzendfout = ? WHERE id = ? AND status = 'definitief'").run(res.fout || 'Onbekende fout', def.id);
    log(def, gebruiker, 'Versturen mislukt', res.fout || '');
    throw new Error(`Factuur ${def.nummer} is aangemaakt, maar versturen is mislukt: ${res.fout || 'onbekende fout'}. Probeer het opnieuw met "Opnieuw versturen".`);
  }
  db.prepare(
    "UPDATE facturen SET status = CASE WHEN status = 'betaald' THEN 'betaald' ELSE 'verstuurd' END, verstuurd_op = ?, verstuurd_naar = ?, verzendfout = NULL WHERE id = ?"
  ).run(new Date().toISOString(), naar.join(', '), def.id);
  log(def, gebruiker, res.testmodus ? 'Verstuurd (testmodus: mail staat in het log)' : 'Verstuurd naar klant', naar.join(', '));

  // Apart naar de verkoopinbox van Reeleezee (de klant ziet dit adres niet).
  const inbox = splitsAdressen(inst('reeleezee_inbox'));
  if (inbox.length) {
    const r2res = await verstuurMailMetBijlagen({
      van: inst('afzender'),
      naar: inbox,
      onderwerp: `${credit ? 'Creditfactuur' : 'Factuur'} ${def.nummer} – ${klant.naam}`,
      tekst: `${credit ? 'Creditfactuur' : 'Factuur'} ${def.nummer} aan ${klant.naam}, ${euro(def.bedrag_incl)}.`,
      bijlagen,
    });
    if (r2res.ok) {
      db.prepare('UPDATE facturen SET reeleezee_op = ? WHERE id = ?').run(new Date().toISOString(), def.id);
      log(def, gebruiker, 'Naar Reeleezee gestuurd', inbox.join(', '));
    } else {
      log(def, gebruiker, 'Naar Reeleezee sturen mislukt', r2res.fout || '');
    }
  }
  if (appInstelling('rlz_auto') !== '0' && rlz.rlzIngesteld() && !def.rlz_op) await stuurNaarReeleezeeApi(haalFactuur(def.id), gebruiker).catch(() => {});
  return haalFactuur(def.id);
}

async function stuurNaarReeleezee(f, gebruiker) {
  const inbox = splitsAdressen(inst('reeleezee_inbox'));
  if (!inbox.length || !f.pdf_bestand) return { ok: false, fout: 'Geen Reeleezee-inbox ingesteld of factuur nog niet definitief.' };
  const klant = klantVoorFactuur(f);
  const credit = f.soort === 'credit';
  const res = await verstuurMailMetBijlagen({
    van: inst('afzender'),
    naar: inbox,
    onderwerp: `${credit ? 'Creditfactuur' : 'Factuur'} ${f.nummer} – ${klant.naam}`,
    tekst: `${credit ? 'Creditfactuur' : 'Factuur'} ${f.nummer} aan ${klant.naam}, ${euro(f.bedrag_incl)}.`,
    bijlagen: [
      { naam: `${f.nummer}.pdf`, type: 'application/pdf', data: fs.readFileSync(bestandPadVoor(f.pdf_bestand)) },
      { naam: `${f.nummer}.xml`, type: 'application/xml', data: actueleUbl(f) },
    ],
  });
  if (res.ok) {
    db.prepare('UPDATE facturen SET reeleezee_op = ? WHERE id = ?').run(new Date().toISOString(), f.id);
    log(f, gebruiker, 'Naar Reeleezee gestuurd', inbox.join(', '));
  } else log(f, gebruiker, 'Naar Reeleezee sturen mislukt', res.fout || '');
  return res;
}


// ---------------------------------------------------------------- Reeleezee API (V78)
const RLZ_CODES = ['hoog', 'laag', 'nul', 'verlegd', 'vrij'];
// V95: gekozen werkwijze: facturen automatisch én direct definitief naar Reeleezee (eenmalig aanzetten).
if (!appInstelling('rlz_v95')) {
  zetAppInstelling('rlz_auto', '1');
  zetAppInstelling('rlz_definitief', '1');
  zetAppInstelling('rlz_v95', '1');
}
function rlzKaart(sleutel) {
  try {
    return JSON.parse(appInstelling(sleutel) || '{}') || {};
  } catch {
    return {};
  }
}
/** De regels zoals ze naar Reeleezee gaan, of een lijst met wat er nog mist. */
function rlzRegels(f) {
  const btwKaart = rlzKaart('rlz_btw');
  const rekKaart = rlzKaart('rlz_rekeningen');
  const standaardRek = appInstelling('rlz_rek_standaard') || '';
  const regels = db
    .prepare('SELECT r.*, g.nummer AS gb_nummer FROM factuurregels r LEFT JOIN grootboekrekeningen g ON g.id = r.grootboek_id WHERE r.factuur_id = ? ORDER BY r.volgorde, r.rowid')
    .all(f.id);
  const mist = new Set();
  const uit = metRegelReferentie(f, metRegelDatum(regels, taalCode(f.taal)), taalCode(f.taal)).map((r) => {
    const tariefId = btwKaart[r.btw_code] || '';
    if (!tariefId) mist.add(`btw-tarief voor "${(BTW[r.btw_code] || BTW.hoog).label}"`);
    const rekeningId = (r.grootboek_id && rekKaart[r.grootboek_id]) || standaardRek;
    return { id: null, omschrijving: r.omschrijving, aantal: r.aantal, prijs: r.prijs, tariefId, rekeningId, btw: r.btw_code };
  });
  if (!regels.length) mist.add('factuurregels');
  return { regels: uit, mist: [...mist] };
}
/** Factuur als concept naar Reeleezee via de API. Geeft { ok, fout }. */
// Eén verzending per factuur tegelijk (dubbelklik, of automatisch + knop).
const rlzBezig = new Set();
export async function stuurNaarReeleezeeApi(f, gebruiker) {
  if (!f || !f.id) return { ok: false, fout: 'Factuur niet gevonden.' };
  if (rlzBezig.has(f.id)) return { ok: false, fout: 'Deze factuur wordt al naar Reeleezee gestuurd. Wacht even en ververs de pagina.' };
  rlzBezig.add(f.id);
  try {
    return await stuurNaarReeleezeeApiIntern(f, gebruiker);
  } finally {
    rlzBezig.delete(f.id);
  }
}

/**
 * Zoekt (alleen lezen) of een factuur al in Reeleezee staat: eerst op het id dat
 * de app eerder gebruikte, dan op factuurnummer + bedrag. Gevonden → koppelen.
 */
async function rlzZoekBestaande(f) {
  const a = encodeURIComponent(rlz.rlzAdmin());
  for (const id of [f.rlz_poging_id, f.rlz_id].filter(Boolean)) {
    const r = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${encodeURIComponent(id)}`);
    if (r.ok && r.data && r.data.id) return r.data;
  }
  const r = await rlz.rlzVraag('GET', `/${a}/SalesInvoices?$orderby=Date%20desc&$top=200`);
  if (!r.ok) return null;
  const rij = Array.isArray(r.data) ? r.data : (r.data && r.data.value) || [];
  const gebruikt = new Set(db.prepare('SELECT rlz_id FROM facturen WHERE rlz_id IS NOT NULL AND id != ?').all(f.id).map((x) => x.rlz_id));
  const kand = rij.filter(
    (x) =>
      !gebruikt.has(x.id) &&
      (String(x.InvoiceNumber || '') === String(f.nummer) || String(x.Reference || '') === String(f.nummer)) &&
      (x.TotalPayableAmount === undefined || x.TotalPayableAmount === null || Math.abs(Number(x.TotalPayableAmount) - Number(f.bedrag_incl)) < 0.02)
  );
  return kand.length === 1 ? kand[0] : null;
}
function rlzKoppelBestaande(f, x, gebruiker, waarom) {
  db.prepare("UPDATE facturen SET rlz_id = ?, rlz_poging_id = NULL, rlz_op = COALESCE(rlz_op, ?), rlz_fout = NULL WHERE id = ?").run(x.id, new Date().toISOString(), f.id);
  zetRlzStatus(f.id, x);
  log(f, gebruiker, 'Gekoppeld aan factuur in Reeleezee', waarom);
}

async function stuurNaarReeleezeeApiIntern(f, gebruiker) {
  if (!f || !f.nummer) return { ok: false, fout: 'De factuur is nog niet definitief.' };
  if (!rlz.rlzIngesteld()) return { ok: false, fout: 'De Reeleezee-koppeling is nog niet ingesteld (Beheer → Koppelingen → Reeleezee).' };
  const { regels, mist } = rlzRegels(f);
  if (mist.length) return { ok: false, fout: `Instelling Reeleezee mist nog: ${mist.join(', ')}.` };
  const klant = f.klant_id ? db.prepare('SELECT * FROM klanten WHERE id = ?').get(f.klant_id) : null;
  if (!klant) return { ok: false, fout: 'De factuur heeft geen klant.' };
  if (f.rlz_status === 'definitief' && f.rlz_id) {
    // Bestaat hij nog in Reeleezee? Verwijderd → opnieuw versturen mag.
    const st = await rlzStatusVanFactuur(f, gebruiker);
    if (st.bestaat !== false)
      return { ok: false, fout: `Deze factuur staat al definitief in Reeleezee${st.boekstuk ? ` (boekstuk ${st.boekstuk})` : ''}. Wil je hem opnieuw sturen, verwijder hem dan eerst in Reeleezee.` };
    f = haalFactuur(f.id);
  }
  let klantId = klant.rlz_id;
  if (!klantId) {
    // Alleen een zekere match (KvK of exact dezelfde naam) koppelen; nooit zelf een klant aanmaken.
    if (!(rlz.rlzCache().klanten || []).length) await rlz.rlzKlantenOphalen();
    const v = rlz.rlzKlantVoorstel(klant);
    if (!v) {
      const fout = `Klant "${klant.naam}" is nog niet gekoppeld aan een relatie in Reeleezee. Koppel hem eerst bij Beheer → Koppelingen → Reeleezee → Relaties koppelen.`;
      db.prepare('UPDATE facturen SET rlz_fout = ? WHERE id = ?').run(fout, f.id);
      return { ok: false, fout };
    }
    klantId = v.id;
    db.prepare('UPDATE klanten SET rlz_id = ? WHERE id = ?').run(klantId, klant.id);
  }
  const rlzId = f.rlz_id || f.rlz_poging_id || randomUUID();
  // Id vóór het versturen bewaren: komt het antwoord van Reeleezee niet (op tijd) terug,
  // dan werkt de volgende poging dezelfde factuur bij in plaats van een tweede aan te maken.
  if (!f.rlz_id) db.prepare('UPDATE facturen SET rlz_poging_id = ? WHERE id = ?').run(rlzId, f.id);
  // Vaste regel-id's per factuur, zodat opnieuw versturen dezelfde regels bijwerkt.
  regels.forEach((r, i) => (r.id = `${rlzId.slice(0, 24)}${String(i + 1).padStart(12, '0')}`));
  const r = await rlz.rlzFactuur({
    id: rlzId,
    klantId,
    datum: f.factuurdatum,
    vervaldatum: f.vervaldatum,
    nummer: f.nummer,
    referentie: f.uw_referentie,
    omschrijving: `${f.soort === 'credit' ? 'Creditfactuur' : 'Factuur'} ${f.nummer}${f.uw_referentie ? ` – uw ref. ${f.uw_referentie}` : ''}`,
    regels,
  });
  if (r.verslag) zetAppInstelling('rlz_laatste', JSON.stringify({ factuur: f.nummer, op: new Date().toISOString(), ...r.verslag }, null, 2).slice(0, 30000));
  if (!r.ok && r.nogNietZichtbaar) {
    const w = 'Reeleezee heeft de factuur aangenomen, maar hij is nog niet zichtbaar. De app controleert het straks opnieuw (of klik later op "Status uit Reeleezee ophalen"). Niet opnieuw versturen.';
    db.prepare('UPDATE facturen SET rlz_fout = ?, rlz_op = ? WHERE id = ?').run(w, new Date().toISOString(), f.id);
    log(f, gebruiker, 'Naar Reeleezee (API)', 'aangenomen, nog niet zichtbaar');
    return { ok: true, waarschuwing: w };
  }
  if (!r.ok && (r.status === 0 || /bestaat|exist|uniek|unique|duplica|in gebruik|already/i.test(r.tekst || ''))) {
    // Vaak staat hij er wél (antwoord te laat, of eerdere poging). Alleen kijken, niet opnieuw schrijven.
    const x = await rlzZoekBestaande(haalFactuur(f.id)).catch(() => null);
    if (x) {
      rlzKoppelBestaande(f, x, gebruiker, r.status === 0 ? 'antwoord van Reeleezee kwam niet op tijd, factuur stond er wel' : 'Reeleezee meldde "bestaat al"');
      let nu = haalFactuur(f.id);
      if (nu.rlz_status !== 'definitief' && appInstelling('rlz_definitief') !== '0') {
        const d = await rlz.rlzFactuurActie(x.id, 17);
        await rlzStatusVanFactuur(haalFactuur(f.id), gebruiker).catch(() => {});
        nu = haalFactuur(f.id);
        if (d.ok || nu.rlz_status === 'definitief') {
          db.prepare("UPDATE facturen SET rlz_status = 'definitief' WHERE id = ?").run(f.id);
          log(f, gebruiker, 'Definitief gemaakt in Reeleezee (API)', '');
          return { ok: true, definitief: true };
        }
      }
      return { ok: true, definitief: nu.rlz_status === 'definitief', waarschuwing: nu.rlz_status === 'definitief' ? '' : 'De factuur stond al in Reeleezee en is nu gekoppeld (nog als concept).' };
    }
  }
  if (!r.ok) {
    // Klant bestaat misschien niet meer in Reeleezee: koppeling vergeten, volgende keer opnieuw zoeken.
    if (r.status === 400 && /entity|customer|relatie|klant/i.test(r.tekst)) db.prepare('UPDATE klanten SET rlz_id = NULL WHERE id = ?').run(klant.id);
    db.prepare('UPDATE facturen SET rlz_fout = ? WHERE id = ?').run(r.tekst.slice(0, 1000), f.id);
    log(f, gebruiker, 'Naar Reeleezee (API) mislukt', r.tekst.slice(0, 300));
    return { ok: false, fout: r.tekst };
  }
  db.prepare("UPDATE facturen SET rlz_id = ?, rlz_poging_id = NULL, rlz_op = ?, rlz_fout = NULL, rlz_status = 'concept' WHERE id = ?").run(rlzId, new Date().toISOString(), f.id);
  if (r.verslag && r.verslag.controle) zetRlzStatus(f.id, r.verslag.controle);
  log(f, gebruiker, f.rlz_id ? 'Bijgewerkt in Reeleezee (API)' : 'Naar Reeleezee (API)', 'concept-verkoopfactuur');
  if (appInstelling('rlz_definitief') !== '0') {
    const d = await rlz.rlzFactuurActie(rlzId, 17);
    const laatste = rlzKaart('rlz_laatste');
    zetAppInstelling('rlz_laatste', JSON.stringify({ ...laatste, definitiefMaken: { status: d.status, antwoord: d.data, fout: d.tekst || null } }, null, 2).slice(0, 30000));
    if (!d.ok) {
      // Misschien is hij al definitief (eerdere poging): status nalezen.
      await rlzStatusVanFactuur(haalFactuur(f.id), gebruiker).catch(() => {});
      if (haalFactuur(f.id).rlz_status === 'definitief') {
        log(f, gebruiker, 'Definitief in Reeleezee', 'stond al definitief');
        return { ok: true, definitief: true };
      }
      const fout = `Factuur staat als concept in Reeleezee, maar definitief maken lukte niet: ${d.tekst}`;
      db.prepare('UPDATE facturen SET rlz_fout = ? WHERE id = ?').run(fout.slice(0, 1000), f.id);
      log(f, gebruiker, 'Definitief maken in Reeleezee mislukt', d.tekst.slice(0, 300));
      return { ok: true, waarschuwing: fout };
    }
    db.prepare("UPDATE facturen SET rlz_status = 'definitief' WHERE id = ?").run(f.id);
    log(f, gebruiker, 'Definitief gemaakt in Reeleezee (API)', '');
    await rlzStatusVanFactuur(haalFactuur(f.id), gebruiker).catch(() => {});
    if (appInstelling('rlz_upload_manier')) await zetPdfInReeleezee(haalFactuur(f.id)).catch(() => {});
    return { ok: true, definitief: true };
  }
  if (appInstelling('rlz_upload_manier')) await zetPdfInReeleezee(haalFactuur(f.id)).catch(() => {});
  return { ok: true };
}


// ---- Factuur onderzoeken in Reeleezee (V122): met voortgang in een pop-up, alleen lezen ----
let rlzTaak = { soort: '', bezig: false, stappen: [], tekst: '', fout: '', nummer: '', klaar: null };
async function rlzOnderzoekFactuur(nummer) {
  const stap = (t) => rlzTaak.stappen.push(t);
  const a = encodeURIComponent(rlz.rlzAdmin());
  let tekst = '';
  // 1. Factuur zoeken: eerst in de app, anders in Reeleezee op factuurnummer.
  stap(`Factuur ${nummer} zoeken…`);
  const inApp = db.prepare('SELECT id, nummer, rlz_id FROM facturen WHERE nummer = ?').get(nummer);
  let rlzId = inApp && inApp.rlz_id;
  if (!rlzId) {
    const l = await rlz.rlzVraag('GET', `/${a}/SalesInvoices?$orderby=Date%20desc&$top=500`);
    if (!l.ok) throw new Error(l.tekst);
    const rij = (Array.isArray(l.data) ? l.data : (l.data && l.data.value) || []).find((x) => String(x.InvoiceNumber || '') === nummer || String(x.Reference || '') === nummer);
    if (rij) rlzId = rij.id;
  }
  if (!rlzId) throw new Error(`Factuur ${nummer} niet gevonden (niet in de app gekoppeld en niet bij de laatste 500 facturen in Reeleezee).`);
  tekst += `// Factuur ${nummer}${inApp ? ' (staat in de app)' : ' (alleen in Reeleezee)'}\n// Reeleezee-id: ${rlzId}`;
  const basis = `/${a}/SalesInvoices/${encodeURIComponent(rlzId)}`;
  // 2. Factuur met alle onderdelen.
  stap('Factuur met bijlagen ophalen…');
  const ex = await rlz.rlzVraag('GET', `${basis}?$expand=*`);
  if (!ex.ok || !ex.data) throw new Error(ex.tekst || 'Factuur niet op te halen.');
  const kort = ['InvoiceNumber', 'Reference', 'ReceiptNumber', 'Date', 'Status', 'Origin', 'TotalPayableAmount'];
  tekst += `\n\n// Factuur (kort)\n${JSON.stringify(Object.fromEntries(kort.filter((k) => k in ex.data).map((k) => [k, ex.data[k]])), null, 1)}`;
  const uploads = Array.isArray(ex.data.UploadList) ? ex.data.UploadList : [];
  tekst += `\n\n// UploadList (bijlagen): ${uploads.length}\n${JSON.stringify(ex.data.UploadList ?? null, null, 1).slice(0, 12000)}`;
  tekst += `\n\n// Velden van de factuur\n${Object.keys(ex.data).join(', ')}`;
  // 3. Per bijlage: waar is hij op te vragen?
  for (const [i, u] of uploads.slice(0, 3).entries()) {
    if (!u || !u.id) continue;
    stap(`Bijlage ${i + 1} van ${Math.min(uploads.length, 3)} onderzoeken…`);
    const uid = encodeURIComponent(u.id);
    const proef = [];
    for (const pad of [`/${a}/Uploads/${uid}`, `/${a}/Files/${uid}`, `/${a}/Documents/${uid}`, `${basis}/Uploads/${uid}`, `${basis}/UploadList/${uid}`]) {
      const r = await rlz.rlzVraag('GET', pad);
      proef.push(`${pad.replace(a, '{admin}').replace(uid, '{bijlage}').replace(encodeURIComponent(rlzId), '{factuur}')}: ${r.status}${r.ok && r.data ? ` ${JSON.stringify(r.data).slice(0, 600)}` : ''}`);
    }
    for (const pad of [`/${a}/Uploads/${uid}/Download`, `/${a}/Files/${uid}/Download`, `${basis}/Uploads/${uid}/Download`]) {
      const r = await rlz.rlzBestand(pad, '*/*');
      proef.push(`${pad.replace(a, '{admin}').replace(uid, '{bijlage}').replace(encodeURIComponent(rlzId), '{factuur}')}: ${r.status || 0}${r.type ? ` (${r.type.split(';')[0]}, ${r.buf ? r.buf.length : 0} bytes)` : ''}`);
    }
    tekst += `\n\n// Bijlage ${i + 1} (${u.FileName || u.Name || u.Description || u.id})\n${proef.join('\n')}`;
  }
  // 4. Onderdelen van de factuur.
  stap('Onderdelen van de factuur controleren…');
  const deel = [];
  for (const d of ['Uploads', 'UploadList', 'Files', 'Attachments', 'Documents']) {
    const r = await rlz.rlzVraag('GET', `${basis}/${d}`);
    deel.push(`${d}: ${r.status}${r.ok && r.data ? ` ${JSON.stringify(r.data).slice(0, 800)}` : ''}`);
  }
  tekst += `\n\n// Onderdelen van de factuur\n${deel.join('\n')}`;
  stap('Toegestane acties ophalen…');
  const act = await rlz.rlzVraag('GET', `${basis}/Actions`);
  tekst += `\n\n// Acties (status ${act.status})\n${JSON.stringify(act.ok ? act.data : act.tekst, null, 1).slice(0, 3000)}`;
  stap('Klaar.');
  return tekst;
}

// ---- PDF als bijlage in Reeleezee (V123) ----
function rlzPdfKaart() {
  const manier = appInstelling('rlz_upload_manier');
  const geprobeerd = rlzKaart('rlz_upload_geprobeerd');
  const open = db
    .prepare("SELECT COUNT(*) AS n FROM facturen WHERE rlz_id IS NOT NULL AND nummer IS NOT NULL AND herkomst != 'reeleezee' AND rlz_pdf_op IS NULL AND pdf_bestand IS NOT NULL AND COALESCE(rlz_status, '') != 'verwijderd'")
    .get().n;
  const gedaan = db.prepare('SELECT COUNT(*) AS n FROM facturen WHERE rlz_pdf_op IS NOT NULL').get().n;
  if (manier)
    return `<p><span class="badge b-ok">werkt</span> Nieuwe facturen krijgen automatisch hun PDF als bijlage in Reeleezee. ${gedaan} factu(u)r(en) hebben er al een.</p>
  ${open ? `<form method="post" action="/beheer/koppelingen/reeleezee/pdfalles" class="form vrij" data-rlz-taak data-titel="PDF's in Reeleezee zetten" data-geen-annuleer><p class="hint">${open} factu(u)r(en) in Reeleezee hebben nog geen PDF. Facturen waar al een PDF met hetzelfde nummer aan hangt, worden overgeslagen.</p><div class="actions"><button class="btn primary">PDF's bij ${open} bestaande factu(u)r(en) zetten</button></div></form>` : '<p class="muted small">Alle facturen in Reeleezee hebben hun PDF.</p>'}`;
  const pogingen = Object.entries(geprobeerd);
  return `<p class="hint">Eerst één proef: de app zet de PDF bij één factuur die al in Reeleezee staat. Elke klik is één poging (minstens een minuut ertussen, anders blokkeert Reeleezee de koppeling). Werkt het, dan gaat het daarna automatisch.</p>
  <form method="post" action="/beheer/koppelingen/reeleezee/pdfproef" class="form vrij" data-rlz-taak data-titel="Proef: PDF in Reeleezee zetten" data-geen-annuleer>
    <div class="fgrid"><label class="f">Factuurnummer (zonder PDF in Reeleezee)<input type="text" name="nummer" maxlength="20" placeholder="bijv. 20260128" required></label></div>
    <div class="actions"><button class="btn primary">Proef doen</button></div></form>
  ${pogingen.length ? `<p class="small muted">Eerder geprobeerd: ${pogingen.map(([m, t]) => `manier ${e(m)} (${e(String(t).slice(0, 120))})`).join(' · ')}</p>` : ''}`;
}
function factuurPdfBuffer(f) {
  if (!f || !f.pdf_bestand) return null;
  try {
    return fs.readFileSync(bestandPadVoor(f.pdf_bestand));
  } catch {
    return null;
  }
}
/** PDF van één factuur in Reeleezee zetten (als hij er nog niet staat). { ok, al, tekst, verslag } */
async function zetPdfInReeleezee(f, manier = appInstelling('rlz_upload_manier')) {
  if (!f || !f.rlz_id || !f.nummer) return { ok: false, tekst: 'Factuur staat niet in Reeleezee.' };
  if (f.herkomst === 'reeleezee') return { ok: false, tekst: 'Factuur komt uit Reeleezee.' };
  if (!manier) return { ok: false, tekst: 'Nog niet bekend hoe een PDF in Reeleezee gezet wordt (eerst de proef doen).' };
  const buf = factuurPdfBuffer(f);
  if (!buf) return { ok: false, tekst: 'Geen PDF van deze factuur in de app.' };
  const naam = `${f.nummer}.pdf`;
  const bestaand = await rlz.rlzBijlagen(f.rlz_id);
  if (bestaand === null) return { ok: false, tekst: 'Bijlagen in Reeleezee niet op te vragen.' };
  if (bestaand.some((u) => String(u.FileName || '').toLowerCase() === naam.toLowerCase())) {
    db.prepare('UPDATE facturen SET rlz_pdf_op = ?, rlz_pdf_fout = NULL WHERE id = ?').run(new Date().toISOString(), f.id);
    return { ok: true, al: true };
  }
  const r = await rlz.rlzPdfUploaden(f.rlz_id, naam, buf, manier);
  if (r.ok) {
    db.prepare('UPDATE facturen SET rlz_pdf_op = ?, rlz_pdf_fout = NULL WHERE id = ?').run(new Date().toISOString(), f.id);
    log(f, null, 'PDF in Reeleezee gezet', naam);
  } else db.prepare('UPDATE facturen SET rlz_pdf_fout = ? WHERE id = ?').run(String(r.tekst || '').slice(0, 500), f.id);
  return r;
}
/** Proef: één manier op één factuur (per klik één poging, minstens een minuut ertussen). */
async function rlzPdfProef(nummer, gebruiker) {
  const stap = (t) => rlzTaak.stappen.push(t);
  const f = db.prepare("SELECT * FROM facturen WHERE nummer = ? AND herkomst != 'reeleezee'").get(nummer);
  if (!f) throw new Error(`Factuur ${nummer} staat niet (als app-factuur) in de app.`);
  if (!f.rlz_id) throw new Error(`Factuur ${nummer} is nog niet naar Reeleezee gestuurd.`);
  if (!factuurPdfBuffer(f)) throw new Error(`Van factuur ${nummer} is geen PDF in de app.`);
  const laatst = appInstelling('rlz_upload_laatste');
  const wacht = laatst ? 65 - Math.floor((Date.now() - new Date(laatst).getTime()) / 1000) : 0;
  if (wacht > 0) throw new Error(`Wacht nog ${wacht} seconden voor de volgende poging (anders blokkeert Reeleezee de koppeling).`);
  const geprobeerd = rlzKaart('rlz_upload_geprobeerd');
  const bekend = appInstelling('rlz_upload_manier');
  const manier = bekend || Object.keys(rlz.RLZ_UPLOAD_MANIEREN).find((m) => !geprobeerd[m]);
  if (!manier) throw new Error('Alle bekende manieren zijn geprobeerd en geen werkte. Stuur de uitkomsten door, dan zoek ik verder.');
  stap(`Bijlagen van factuur ${nummer} in Reeleezee bekijken…`);
  stap(`Manier ${manier} proberen: ${rlz.RLZ_UPLOAD_MANIEREN[manier]}…`);
  zetAppInstelling('rlz_upload_laatste', new Date().toISOString());
  const r = await zetPdfInReeleezee(f, manier);
  if (r.ok) {
    zetAppInstelling('rlz_upload_manier', manier);
    stap(r.al ? 'De PDF stond er al.' : 'Gelukt: de PDF staat bij de factuur in Reeleezee.');
    logActie(gebruiker, 'PDF naar Reeleezee: manier gevonden', 'facturatie', f.id, manier);
  } else {
    if (!bekend) zetAppInstelling('rlz_upload_geprobeerd', JSON.stringify({ ...geprobeerd, [manier]: String(r.tekst || '').slice(0, 300) }));
    stap(`Niet gelukt met manier ${manier}.`);
  }
  const volgende = Object.keys(rlz.RLZ_UPLOAD_MANIEREN).find((m) => m !== manier && !geprobeerd[m]);
  return `// PDF-proef factuur ${nummer}, manier ${manier}: ${r.ok ? 'GELUKT' : 'NIET GELUKT'}\n${r.ok ? '' : `// Melding: ${r.tekst}\n${volgende && !bekend ? `// Over een minuut kun je manier ${volgende} proberen met dezelfde knop.\n` : ''}`}\n${JSON.stringify(r.verslag || {}, null, 1).slice(0, 8000)}`;
}
/** PDF's bij alle facturen die al in Reeleezee staan (en er nog geen hebben). Stopt bij de eerste fout. */
async function rlzPdfAlles(gebruiker) {
  const stap = (t) => rlzTaak.stappen.push(t);
  if (!appInstelling('rlz_upload_manier')) throw new Error('Doe eerst de proef met één factuur.');
  const lijst = db
    .prepare("SELECT * FROM facturen WHERE rlz_id IS NOT NULL AND nummer IS NOT NULL AND herkomst != 'reeleezee' AND rlz_pdf_op IS NULL AND pdf_bestand IS NOT NULL AND COALESCE(rlz_status, '') != 'verwijderd' ORDER BY nummer LIMIT 300")
    .all();
  stap(`${lijst.length} facturen zonder PDF in Reeleezee gevonden.`);
  let gezet = 0;
  let al = 0;
  for (const [i, f] of lijst.entries()) {
    rlzTaak.stappen[rlzTaak.stappen.length - 1] = `Factuur ${f.nummer} (${i + 1} van ${lijst.length})…`;
    const r = await zetPdfInReeleezee(f);
    if (!r.ok) {
      stap(`Gestopt bij factuur ${f.nummer}: ${r.tekst}`);
      logActie(gebruiker, "PDF's naar Reeleezee", 'facturatie', null, `${gezet} gezet, gestopt bij ${f.nummer}`);
      return `${gezet} PDF's gezet, ${al} stonden er al. Gestopt bij factuur ${f.nummer}: ${r.tekst}`;
    }
    if (r.al) al++;
    else gezet++;
    if (i < lijst.length - 1) stap('');
  }
  if (lijst.length) rlzTaak.stappen[rlzTaak.stappen.length - 1] = `Alle ${lijst.length} facturen gedaan.`;
  logActie(gebruiker, "PDF's naar Reeleezee", 'facturatie', null, `${gezet} gezet, ${al} stonden er al`);
  return `Klaar: ${gezet} PDF's in Reeleezee gezet${al ? `, ${al} stonden er al` : ''}.`;
}

function rlzAppKlanten() {
  return db
    .prepare(
      `SELECT k.*, (SELECT COUNT(*) FROM facturen f WHERE f.klant_id = k.id) AS n_facturen
       FROM klanten k WHERE COALESCE(k.type, 'klant') != 'leverancier' OR EXISTS (SELECT 1 FROM facturen f WHERE f.klant_id = k.id) ORDER BY k.naam`
    )
    .all();
}
function rlzKlantenStand() {
  const k = rlzAppKlanten();
  const gekoppeld = k.filter((x) => x.rlz_id).length;
  return { gekoppeld, open: k.length - gekoppeld };
}
function pagRlzRelaties(gebruiker, url) {
  const cache = rlz.rlzCache();
  const rk = cache.klanten || [];
  const perId = new Map(rk.map((c) => [c.id, c]));
  const filter = url.searchParams.get('toon') || 'open';
  const alle = rlzAppKlanten();
  const rijen = alle.filter((k) => filter === 'alle' || !k.rlz_id || !perId.has(k.rlz_id));
  const opties = rk.map((c) => `<option value="${e(c.id)}">${e(c.naam)}${c.plaats ? ` – ${e(c.plaats)}` : ''}${c.nr !== '' ? ` (#${e(c.nr)})` : ''}</option>`).join('');
  const rijHtml = (k) => {
    const huidig = k.rlz_id && perId.has(k.rlz_id) ? k.rlz_id : '';
    const voorstel = huidig ? null : rlz.rlzKlantVoorstel(k, rk);
    const gekozen = huidig || (voorstel && voorstel.id) || '';
    const label = huidig ? '<span class="badge b-ok">gekoppeld</span>' : voorstel ? `<span class="badge b-blue">voorstel (${e(voorstel.op)})</span>` : k.rlz_id ? '<span class="badge b-warn">relatie niet meer gevonden</span>' : '<span class="badge b-warn">kies</span>';
    return `<tr><td><b>${e(k.naam)}</b><br><small class="muted">${e([k.adres && String(k.adres).split('\n')[0], k.postcode, k.plaats].filter(Boolean).join(', '))}${k.kvk_nummer ? ` · KvK ${e(k.kvk_nummer)}` : ''}${k.n_facturen ? ` · ${k.n_facturen} factu${k.n_facturen === 1 ? 'ur' : 'ren'}` : ''}</small></td>
      <td>${label}</td>
      <td><input type="hidden" name="klant" value="${e(k.id)}"><select name="rlz" style="min-width:280px">
        <option value="">— niet koppelen —</option><option value="nieuw">+ Nieuw aanmaken in Reeleezee</option>${opties.replace(`value="${e(gekozen)}"`, `value="${e(gekozen)}" selected`)}
      </select></td></tr>`;
  };
  return `<div class="pagehead"><div><h1>Relaties koppelen</h1><p>Per klant de juiste relatie in Reeleezee. Voorstellen op KvK-nummer of naam staan al klaar; controleer ze en sla op.</p></div><div class="actions"><a class="btn ghost" href="/beheer/koppelingen/reeleezee">Terug</a></div></div>
${beheerTabs('koppelingen')}<p class="small"><a href="/beheer/koppelingen">← Alle koppelingen</a></p>
${flash(url)}
<section class="card">
  <div class="card-head"><h2>${rk.length} relaties in Reeleezee</h2>
    <form method="post" action="/beheer/koppelingen/reeleezee/relaties" class="form"><input type="hidden" name="stap" value="ophalen"><button class="btn ghost sm">Opnieuw ophalen uit Reeleezee</button></form></div>
  <div class="subtabs"><a href="?toon=open" class="${filter === 'open' ? 'active' : ''}">Nog te koppelen (${alle.filter((k) => !k.rlz_id || !perId.has(k.rlz_id)).length})</a><a href="?toon=alle" class="${filter === 'alle' ? 'active' : ''}">Alle klanten (${alle.length})</a></div>
  ${rk.length ? '' : '<div class="flash info">Nog geen relaties opgehaald. Klik op "Opnieuw ophalen uit Reeleezee".</div>'}
  ${rijen.length ? `<form method="post" action="/beheer/koppelingen/reeleezee/relaties" class="form"><input type="hidden" name="stap" value="koppel"><input type="hidden" name="toon" value="${e(filter)}">
    <div class="tabel-wrap"><table class="tabel"><thead><tr><th>Klant in de app</th><th>Stand</th><th>Relatie in Reeleezee</th></tr></thead><tbody>${rijen.map(rijHtml).join('')}</tbody></table></div>
    <p class="hint">"Nieuw aanmaken" maakt de relatie in Reeleezee met naam, adres, postcode, plaats, e-mail en KvK uit de app. Kies dat alleen als hij er echt nog niet in staat.</p>
    <div class="actions"><button class="btn primary">${icoon('check')}Koppelingen opslaan</button></div></form>` : '<p class="muted" style="padding:14px">Alle klanten zijn gekoppeld.</p>'}
</section>`;
}

// ---- Status en boekstuknummer uit Reeleezee ----
const RLZ_STATUS_TEKST = { 1: 'Concept', 2: 'Openstaand', 3: 'Betaald' };
export function rlzStatusTekst(f) {
  if (f.rlz_status === 'verwijderd') return 'Niet meer in Reeleezee';
  if (f.rlz_rlzstatus === null || f.rlz_rlzstatus === undefined) return '';
  const open = Number(f.rlz_open);
  if (Number(f.rlz_rlzstatus) === 2 && Number.isFinite(open) && Math.abs(open) > 0.004 && Math.abs(open) < Math.abs(Number(f.bedrag_incl)) - 0.004) return 'Deels betaald';
  return RLZ_STATUS_TEKST[f.rlz_rlzstatus] || `Status ${f.rlz_rlzstatus}`;
}
const isBetaaldInRlz = (x) => Number(x.Status) === 3 || (Number(x.Status) >= 2 && x.BaseRemainingAmount !== undefined && x.BaseRemainingAmount !== null && Math.abs(Number(x.BaseRemainingAmount)) < 0.005 && Math.abs(Number(x.TotalPaidAmount || 0)) > 0);
function zetRlzStatus(factuurId, x) {
  db.prepare(
    `UPDATE facturen SET rlz_rlzstatus = ?, rlz_boekstuk = COALESCE(?, rlz_boekstuk), rlz_open = ?, rlz_gecontroleerd = ?,
       rlz_status = CASE WHEN ? >= 2 THEN 'definitief' ELSE COALESCE(rlz_status, 'concept') END WHERE id = ?`
  ).run(Number(x.Status) || null, x.ReceiptNumber || null, x.BaseRemainingAmount ?? null, new Date().toISOString(), Number(x.Status) || 0, factuurId);
}
function zetBetaaldUitRlz(f, gebruiker) {
  if (!['verstuurd', 'definitief'].includes(f.status)) return false;
  const vandaag = huidigeDatum();
  db.prepare("UPDATE facturen SET status = 'betaald', betaald_op = ? WHERE id = ? AND status IN ('verstuurd', 'definitief')").run(vandaag, f.id);
  log(f, gebruiker, 'Betaald (volgens Reeleezee)', datumNl(vandaag));
  return true;
}
/** Eén factuur opvragen in Reeleezee. { bestaat: true|false|null (onbekend), boekstuk, betaald } */
async function rlzStatusVanFactuur(f, gebruiker = null) {
  if (!rlz.rlzIngesteld()) return { bestaat: null };
  if (!f.rlz_id && f.rlz_poging_id) {
    // Verzending waarvan het antwoord niet (op tijd) kwam: staat hij er inmiddels?
    const p = await rlz.rlzVraag('GET', `/${encodeURIComponent(rlz.rlzAdmin())}/SalesInvoices/${encodeURIComponent(f.rlz_poging_id)}`);
    if (!(p.ok && p.data && p.data.id)) return { bestaat: null, fout: 'De factuur is nog niet zichtbaar in Reeleezee. Probeer het over een paar minuten nog eens.' };
    rlzKoppelBestaande(f, p.data, gebruiker, 'later teruggevonden in Reeleezee');
    f = haalFactuur(f.id);
  }
  if (!f.rlz_id) return { bestaat: null };
  const a = encodeURIComponent(rlz.rlzAdmin());
  const r = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${encodeURIComponent(f.rlz_id)}`);
  if (r.status === 404) {
    db.prepare("UPDATE facturen SET rlz_id = NULL, rlz_poging_id = NULL, rlz_status = 'verwijderd', rlz_rlzstatus = NULL, rlz_boekstuk = NULL, rlz_open = NULL, rlz_gecontroleerd = ? WHERE id = ?").run(new Date().toISOString(), f.id);
    log(f, gebruiker, 'Niet meer in Reeleezee', 'verwijderd in Reeleezee; kan opnieuw worden verstuurd');
    return { bestaat: false };
  }
  if (!r.ok || !r.data) return { bestaat: null, fout: r.tekst };
  zetRlzStatus(f.id, r.data);
  const betaald = isBetaaldInRlz(r.data) && zetBetaaldUitRlz(f, gebruiker);
  return { bestaat: true, boekstuk: r.data.ReceiptNumber || f.rlz_boekstuk, betaald };
}

/**
 * Status, boekstuknummer en betaling uit Reeleezee voor alle facturen die
 * daar staan (of horen te staan). Facturen zonder Reeleezee-id (ouder) worden
 * gezocht op factuurnummer + bedrag. Elke 30 minuten en met een knop.
 */
export async function rlzBetaalstatus(gebruiker = null) {
  if (!rlz.rlzIngesteld()) return { ok: false, fout: 'De Reeleezee-koppeling is niet ingesteld.' };
  let aantal = 0;
  let verwijderd = 0;
  // 1. Oudere facturen zonder koppeling: zoeken in de lijst op nummer + bedrag.
  const zonder = db.prepare("SELECT * FROM facturen WHERE nummer IS NOT NULL AND rlz_id IS NULL AND COALESCE(rlz_status, '') != 'verwijderd' AND status IN ('verstuurd', 'definitief')").all();
  if (zonder.length) {
    const a = encodeURIComponent(rlz.rlzAdmin());
    const oudste = zonder.map((f) => f.factuurdatum).filter(Boolean).sort()[0] || '2000-01-01';
    const lijst = [];
    for (let skip = 0; skip < 5000; skip += 500) {
      const r = await rlz.rlzVraag('GET', `/${a}/SalesInvoices?$orderby=Date%20desc&$top=500&$skip=${skip}`);
      if (!r.ok) return { ok: false, fout: r.tekst };
      const rij = Array.isArray(r.data) ? r.data : (r.data && r.data.value) || [];
      lijst.push(...rij);
      if (rij.length < 500 || rij.some((x) => String(x.Date || '').slice(0, 10) < oudste)) break;
    }
    const perNummer = new Map();
    for (const x of lijst) if (x.InvoiceNumber) perNummer.set(String(x.InvoiceNumber), [...(perNummer.get(String(x.InvoiceNumber)) || []), x]);
    const gebruikt = new Set(db.prepare('SELECT rlz_id FROM facturen WHERE rlz_id IS NOT NULL').all().map((x) => x.rlz_id));
    for (const f of zonder) {
      const kand = (perNummer.get(String(f.nummer)) || []).filter((y) => !gebruikt.has(y.id) && Math.abs(Number(y.TotalPayableAmount) - Number(f.bedrag_incl)) < 0.02);
      if (kand.length !== 1) continue;
      db.prepare('UPDATE facturen SET rlz_id = ?, rlz_poging_id = NULL WHERE id = ?').run(kand[0].id, f.id);
      gebruikt.add(kand[0].id);
    }
  }
  // 1b. Verzendingen waarvan het antwoord niet (op tijd) kwam: staat hij er inmiddels?
  for (const f of db.prepare('SELECT * FROM facturen WHERE rlz_id IS NULL AND rlz_poging_id IS NOT NULL LIMIT 20').all()) {
    const a = encodeURIComponent(rlz.rlzAdmin());
    const r = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${encodeURIComponent(f.rlz_poging_id)}`);
    if (r.ok && r.data && r.data.id) rlzKoppelBestaande(f, r.data, gebruiker, 'later teruggevonden in Reeleezee');
  }
  // 2. Alle gekoppelde facturen die nog niet betaald zijn, of nog geen boekstuknummer hebben: één voor één opvragen.
  const te = db
    .prepare("SELECT * FROM facturen WHERE rlz_id IS NOT NULL AND (status IN ('verstuurd', 'definitief') OR rlz_boekstuk IS NULL OR COALESCE(rlz_rlzstatus, 0) < 3) ORDER BY factuurdatum DESC LIMIT 200")
    .all();
  for (const f of te) {
    const st = await rlzStatusVanFactuur(f, gebruiker);
    if (st.bestaat === null && st.fout && /niet bereikbaar|Inloggen|te veel/i.test(st.fout)) return { ok: false, fout: st.fout };
    if (st.bestaat === false) verwijderd++;
    if (st.betaald) aantal++;
  }
  zetAppInstelling('rlz_betaal_op', new Date().toISOString());
  return { ok: true, aantal, verwijderd, bekeken: te.length };
}


// ---------------------------------------------------------------- Verkoopfacturen uit Reeleezee (V97)
// Alle definitieve verkoopfacturen uit Reeleezee die nog niet in de app staan,
// komen als "alleen inzien"-factuur in de app (herkomst = 'reeleezee'), met
// regels, status, boekstuknummer en de PDF van Reeleezee. Loopt op de
// achtergrond (veel facturen = veel aanroepen, met ruim een seconde ertussen).
const PDF_KANDIDATEN = ['Download', 'Pdf', 'PDF', 'Print', 'Document', 'Report'];
async function rlzPdfVoor(rlzId) {
  const a = encodeURIComponent(rlz.rlzAdmin());
  const basis = `/${a}/SalesInvoices/${encodeURIComponent(rlzId)}`;
  const bekend = appInstelling('rlz_pdf_pad');
  const isPdf = (r) => r.ok && r.buf && r.buf.length > 100 && r.buf.subarray(0, 5).toString('latin1') === '%PDF-';
  if (bekend && bekend !== 'geen') {
    const r = await rlz.rlzBestand(`${basis}/${bekend}`);
    return isPdf(r) ? r.buf : null;
  }
  // Eén keer per dag opnieuw zoeken als het eerder niet lukte.
  const laatst = appInstelling('rlz_pdf_gezocht');
  if (bekend === 'geen' && laatst && Date.now() - new Date(laatst).getTime() < 864e5) return null;
  const geprobeerd = [];
  for (const k of PDF_KANDIDATEN) {
    const r = await rlz.rlzBestand(`${basis}/${k}`);
    geprobeerd.push(`${k}: ${r.status || 0}${r.type ? ` ${r.type}` : ''}`);
    if (isPdf(r)) {
      zetAppInstelling('rlz_pdf_pad', k);
      zetAppInstelling('rlz_pdf_proef', geprobeerd.join(' · '));
      return r.buf;
    }
  }
  zetAppInstelling('rlz_pdf_pad', 'geen');
  zetAppInstelling('rlz_pdf_gezocht', new Date().toISOString());
  zetAppInstelling('rlz_pdf_proef', geprobeerd.join(' · '));
  return null;
}
function bewaarPdf(nummer, buf) {
  const jaar = /^\d{4}/.test(nummer) ? nummer.slice(0, 4) : 'reeleezee';
  const map = path.join(FACTUREN_DIR, jaar);
  fs.mkdirSync(map, { recursive: true });
  const naam = `${String(nummer).replace(/[^\w.-]/g, '_')}.pdf`;
  fs.writeFileSync(path.join(map, naam), buf, { mode: 0o600 });
  return `${jaar}/${naam}`;
}
function btwCodeUitRlz(tariefId) {
  const kaart = rlzKaart('rlz_btw');
  const code = Object.keys(kaart).find((c) => kaart[c] === tariefId);
  if (code) return code;
  const t = (rlz.rlzCache().tarieven || []).find((x) => x.id === tariefId);
  if (t && t.verlegd) return 'verlegd';
  if (t && t.vrij) return 'vrij';
  if (t && Number(t.pct) === 9) return 'laag';
  if (t && Number(t.pct) === 0) return 'nul';
  return 'hoog';
}
const rlzImportStand = () => {
  try {
    return JSON.parse(appInstelling('rlz_import') || 'null') || {};
  } catch {
    return {};
  }
};
let importBezig = false;
async function importeerEenFactuur(x, a) {
  const id = encodeURIComponent(x.id);
  let d = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${id}?$expand=*`);
  if (!d.ok) d = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${id}`);
  if (!d.ok || !d.data) return { fout: d.tekst || 'niet op te halen' };
  const inv = d.data;
  let regels = Array.isArray(inv.DocumentLineList) ? inv.DocumentLineList : null;
  if (!regels) {
    const l = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${id}/Lines`);
    regels = l.ok ? (Array.isArray(l.data) ? l.data : (l.data && l.data.value) || []) : [];
  }
  let entiteit = inv.Entity && inv.Entity.id ? inv.Entity : null;
  if (!entiteit) {
    const en = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${id}/Entity`);
    if (en.ok && en.data && en.data.id) entiteit = en.data;
  }
  const klant = entiteit ? db.prepare('SELECT * FROM klanten WHERE rlz_id = ?').get(entiteit.id) : null;
  const nummer = String(inv.InvoiceNumber || x.InvoiceNumber || inv.Reference || '').trim() || `RLZ-${(inv.ReceiptNumber || x.id).slice(-8)}`;
  if (db.prepare('SELECT 1 FROM facturen WHERE nummer = ?').get(nummer)) return { fout: `nummer ${nummer} bestaat al in de app met een ander bedrag` };
  const status = Number(inv.Status) === 3 || isBetaaldInRlz(inv) ? 'betaald' : 'verstuurd';
  const datum = String(inv.Date || '').slice(0, 10) || null;
  const fid = nieuweId();
  const snapshot = klant
    ? null
    : JSON.stringify({ naam: (entiteit && (entiteit.Name || entiteit.SearchName)) || 'Onbekende klant (Reeleezee)', adres: entiteit && entiteit.FullAddress ? String(entiteit.FullAddress).split('\n')[0] : null, plaats: entiteit && entiteit.City, land: 'NL' });
  const credit = !!inv.IsCreditInvoice || Number(inv.TotalPayableAmount) < 0;
  db.prepare(
    `INSERT INTO facturen (id, nummer, soort, klant_id, klant_snapshot, status, factuurdatum, vervaldatum, betaaltermijn, onze_referentie, opmerking,
       bedrag_excl, btw_bedrag, bedrag_incl, verstuurd_op, betaald_op, herkomst, rlz_id, rlz_op, rlz_status, rlz_rlzstatus, rlz_boekstuk, rlz_open, rlz_gecontroleerd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reeleezee', ?, ?, 'definitief', ?, ?, ?, ?)`
  ).run(
    fid, nummer, credit ? 'credit' : 'factuur', klant ? klant.id : null, snapshot, status, datum, String(inv.DueDate || '').slice(0, 10) || null,
    Number(inv.DueDays) || 30, inv.ReceiptNumber || null, [inv.Header, inv.Description].filter(Boolean).join(' – ').slice(0, 1000) || null,
    Number(inv.TotalNetAmount ?? inv.BaseNetAmount) || 0, Number(inv.TotalTaxAmount ?? inv.BaseTaxAmount) || 0, Number(inv.TotalPayableAmount ?? x.TotalPayableAmount) || 0,
    datum ? `${datum}T12:00:00.000Z` : null, status === 'betaald' ? datum : null,
    x.id, new Date().toISOString(), Number(inv.Status) || null, inv.ReceiptNumber || null, inv.BaseRemainingAmount ?? null, new Date().toISOString()
  );
  regels.sort((p, q) => (Number(p.Sequence) || 0) - (Number(q.Sequence) || 0)).forEach((r, i) => {
    const code = btwCodeUitRlz(r.TaxRate && r.TaxRate.id);
    const aantal = Number(r.Quantity ?? 1) || 0;
    const prijs = Number(r.Price ?? 0) || 0;
    db.prepare(
      `INSERT INTO factuurregels (id, factuur_id, volgorde, omschrijving, aantal, prijs, btw_code, btw_percentage, bedrag_excl)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(nieuweId(), fid, i, String(r.Description || '').slice(0, 2000) || '—', aantal, prijs, code, (BTW[code] || BTW.hoog).pct, rond(Number(r.TotalNetAmount ?? aantal * prijs)));
  });
  const pdf = await rlzPdfVoor(x.id).catch(() => null);
  if (pdf) db.prepare('UPDATE facturen SET pdf_bestand = ? WHERE id = ?').run(bewaarPdf(nummer, pdf), fid);
  log(fid, null, 'Opgehaald uit Reeleezee', `${inv.ReceiptNumber || ''}${pdf ? ' met PDF' : ''}`);
  return { ok: true, pdf: !!pdf };
}
/** Achtergrondtaak: alle nog niet bekende verkoopfacturen uit Reeleezee ophalen. */
export async function rlzFacturenOphalen({ max = 500 } = {}) {
  if (importBezig || !rlz.rlzIngesteld()) return;
  importBezig = true;
  const stand = { gestart: new Date().toISOString(), klaar: null, gevonden: 0, nieuw: 0, gekoppeld: 0, metPdf: 0, fouten: [] };
  const bewaar = () => zetAppInstelling('rlz_import', JSON.stringify(stand));
  bewaar();
  try {
    const a = encodeURIComponent(rlz.rlzAdmin());
    const lijst = [];
    for (let skip = 0; skip < 20000; skip += 500) {
      const r = await rlz.rlzVraag('GET', `/${a}/SalesInvoices?$orderby=Date%20asc&$top=500&$skip=${skip}`);
      if (!r.ok) {
        stand.fouten.push(r.tekst);
        break;
      }
      const rij = Array.isArray(r.data) ? r.data : (r.data && r.data.value) || [];
      lijst.push(...rij);
      if (rij.length < 500) break;
    }
    const definitief = lijst.filter((x) => Number(x.Status) >= 2 && !x.IsArchived);
    stand.gevonden = definitief.length;
    const bekend = new Set(db.prepare('SELECT rlz_id FROM facturen WHERE rlz_id IS NOT NULL').all().map((r) => r.rlz_id));
    for (const x of definitief) {
      if (bekend.has(x.id)) continue;
      // Al in de app (zelfde nummer en bedrag)? Dan alleen koppelen.
      const zelfde = x.InvoiceNumber ? db.prepare('SELECT * FROM facturen WHERE nummer = ? AND rlz_id IS NULL').get(String(x.InvoiceNumber)) : null;
      if (zelfde && Math.abs(Number(zelfde.bedrag_incl) - Number(x.TotalPayableAmount)) < 0.02) {
        db.prepare("UPDATE facturen SET rlz_id = ?, rlz_status = 'definitief' WHERE id = ?").run(x.id, zelfde.id);
        stand.gekoppeld++;
        bewaar();
        continue;
      }
      if (stand.nieuw >= max) break;
      const u = await importeerEenFactuur(x, a).catch((fout) => ({ fout: fout.message }));
      if (u.ok) {
        stand.nieuw++;
        if (u.pdf) stand.metPdf++;
      } else if (stand.fouten.length < 20) stand.fouten.push(`${x.InvoiceNumber || x.id}: ${u.fout}`);
      if (/niet bereikbaar|Inloggen bij Reeleezee|te veel/i.test(u.fout || '')) break;
      bewaar();
    }
  } catch (fout) {
    stand.fouten.push(fout.message);
  } finally {
    stand.klaar = new Date().toISOString();
    bewaar();
    importBezig = false;
  }
}
export const rlzImportBezig = () => importBezig;

function pagReeleezee(gebruiker, url) {
  const inlog = rlz.rlzInlog();
  const cache = rlz.rlzCache();
  const admin = rlz.rlzAdmin();
  const btwKaart = rlzKaart('rlz_btw');
  const rekKaart = rlzKaart('rlz_rekeningen');
  const tarieven = cache.tarieven || [];
  const rekeningen = cache.rekeningen || [];
  const opt = (lijst, gekozen, leeg = '— kies —') =>
    `<option value="">${leeg}</option>` + lijst.map((x) => `<option value="${e(x.id)}"${x.id === gekozen ? ' selected' : ''}>${e(x.label)}</option>`).join('');
  const tarLijst = tarieven.map((t) => ({ id: t.id, label: String(t.naam) }));
  const rekLijst = rekeningen.map((r) => ({ id: r.id, label: `${r.nummer} ${r.naam}`.trim() }));
  const omzet = db.prepare("SELECT * FROM grootboekrekeningen WHERE actief = 1 AND soort = 'omzet' ORDER BY nummer").all();
  const rekVoorstel = (g) => rekKaart[g.id] || (rekeningen.find((r) => String(r.nummer) === String(g.nummer)) || {}).id || '';
  const stap = (n, titel, klaar) => `<h2>${klaar ? icoon('check') : `<span class="stapnr">${n}</span>`} ${titel}</h2>`;
  const voorbeeld = appInstelling('rlz_voorbeeld') || '';
  return `<div class="pagehead"><div><h1>Reeleezee-koppeling</h1><p>Facturen gaan via de API naar Reeleezee en worden daar direct definitief. De betaalstatus komt elk half uur terug naar de app.</p></div></div>
${beheerTabs('koppelingen')}<p class="small"><a href="/beheer/koppelingen">← Alle koppelingen</a></p>
${flash(url)}
<div style="max-width:900px">
<section class="card form">${stap(1, 'Inloggen', !!inlog)}
  <p class="hint">Gebruik een Reeleezee-gebruiker met API-toegang (bij voorkeur een aparte gebruiker voor deze koppeling). Het wachtwoord wordt versleuteld opgeslagen en nooit meer getoond.</p>
  <form method="post" action="/beheer/koppelingen/reeleezee" class="form" autocomplete="off"><input type="hidden" name="stap" value="inlog">
    <div class="fgrid">
      <label class="f">Gebruikersnaam<input type="text" name="rlz_gebruiker" value="${e(inlog ? inlog.gebruiker : appInstelling('rlz_gebruiker') || '')}" maxlength="200" autocomplete="off" required></label>
      <label class="f">Wachtwoord<input type="password" name="rlz_wachtwoord" maxlength="200" autocomplete="new-password" placeholder="${inlog ? '•••••••• (leeg = ongewijzigd)' : ''}"${inlog ? '' : ' required'}></label>
    </div>
    <div class="actions"><button class="btn primary">${icoon('check')}Opslaan en verbinding testen</button></div>
  </form>
  ${inlog ? `<form method="post" action="/beheer/koppelingen/reeleezee" class="form" data-confirm="Koppeling met Reeleezee verwijderen? Inlog en instellingen worden gewist."><input type="hidden" name="stap" value="ontkoppel"><button class="btn ghost">Ontkoppelen</button></form>` : ''}
</section>
${inlog ? `<section class="card form">${stap(2, 'Administratie', !!admin)}
  <form method="post" action="/beheer/koppelingen/reeleezee" class="form"><input type="hidden" name="stap" value="admin">
    <label class="f">Administratie<select name="rlz_admin" required>${opt((cache.admins || []).map((a) => ({ id: a.id, label: a.naam })), admin)}</select></label>
    <div class="actions"><button class="btn primary">Kiezen en lijsten ophalen</button></div>
  </form>
</section>` : ''}
${inlog && admin ? `<section class="card form">${stap(3, 'Btw-tarieven en omzetrekeningen', RLZ_CODES.slice(0, 1).every((c) => btwKaart[c]))}
  <p class="hint">Koppel de btw-soorten en omzetrekeningen van de app aan die van Reeleezee. Bijgewerkt: ${cache.bijgewerkt ? datumNl(cache.bijgewerkt) : '—'}.</p>
  <form method="post" action="/beheer/koppelingen/reeleezee" class="form"><input type="hidden" name="stap" value="kaart">
    <div class="fgrid">${RLZ_CODES.map((c) => `<label class="f">Btw ${e(BTW[c].label)}<select name="btw_${c}">${opt(tarLijst, btwKaart[c] || rlz.rlzTariefVoorstel(c, tarieven))}</select></label>`).join('')}</div>
    <h3>Omzetrekeningen</h3>
    ${rekeningen.length ? `<div class="fgrid">${omzet.map((g) => `<label class="f">${e(g.nummer)} ${e(g.naam)}<select name="rek_${g.id}">${opt(rekLijst, rekVoorstel(g), '— standaard —')}</select></label>`).join('')}
      <label class="f">Standaard (regels zonder rekening)<select name="rek_standaard">${opt(rekLijst, appInstelling('rlz_rek_standaard') || '', '— geen (Reeleezee kiest) —')}</select></label></div>`
      : `<p class="muted">Geen grootboekrekeningen ontvangen van Reeleezee. Reeleezee kiest dan zelf de omzetrekening.${cache.rekeningenFout ? `<br><small>Reden: ${e(cache.rekeningenFout)}</small>` : ''}</p>`}
    <label class="check"><input type="checkbox" name="rlz_auto" value="1"${appInstelling('rlz_auto') !== '0' ? ' checked' : ''}> Facturen na versturen automatisch naar Reeleezee zetten</label>
    <label class="check"><input type="checkbox" name="rlz_definitief" value="1"${appInstelling('rlz_definitief') !== '0' ? ' checked' : ''}> Facturen in Reeleezee direct definitief maken (de app verstuurt de factuur al naar de klant; Reeleezee mailt niets)</label>
    <div class="actions"><button class="btn primary">${icoon('check')}Opslaan</button></div>
  </form>
  <form method="post" action="/beheer/koppelingen/reeleezee" class="form"><input type="hidden" name="stap" value="verversen"><button class="btn ghost">Lijsten opnieuw ophalen uit Reeleezee</button></form>
</section>
<section class="card form">${stap(4, 'Relaties koppelen', rlzKlantenStand().open === 0)}
  <p class="hint">Koppel elke klant van de app aan de juiste relatie in Reeleezee. Een factuur gaat pas naar Reeleezee als de klant gekoppeld is.</p>
  <p>${(() => { const st = rlzKlantenStand(); return `<b>${st.gekoppeld}</b> gekoppeld · <b>${st.open}</b> nog niet`; })()}</p>
  <div class="actions"><a class="btn primary" href="/beheer/koppelingen/reeleezee/relaties">Relaties koppelen</a></div>
</section>
<section class="card form"><h2>Controle</h2>
  <p class="hint">Bekijkt één factuur in Reeleezee (alleen lezen): gegevens, bijlagen (PDF) en waar die op te halen zijn. De voortgang en de uitkomst verschijnen in een pop-up.</p>
  <form method="post" action="/beheer/koppelingen/reeleezee/onderzoek" class="form vrij rlz-onderzoek-form" data-rlz-taak data-titel="Factuur onderzoeken" data-geen-annuleer>
    <div class="fgrid"><label class="f">Factuurnummer<input type="text" name="nummer" maxlength="20" placeholder="bijv. 20260111" required></label></div>
    <div class="actions"><button class="btn primary">Factuur onderzoeken</button></div></form>
  <dialog class="kosten-dialoog rlz-onderzoek-dlg" id="rlz-onderzoek-dlg" aria-labelledby="rlz-onderzoek-titel">
    <div class="kosten-dialoog-kop"><h2 id="rlz-onderzoek-titel">Factuur onderzoeken</h2><button type="button" class="btn sm ghost" data-dialoog-sluit aria-label="Sluiten">✕</button></div>
    <ol class="rlz-stappen" data-rlz-stappen></ol>
    <div class="rlz-uitkomst" data-rlz-uitkomst hidden>
      <p class="small muted">Kopieer deze uitkomst en stuur hem door.</p>
      <pre class="codeblok" data-rlz-tekst></pre>
      <div class="actions"><button type="button" class="btn primary" data-rlz-kopieer>Kopiëren</button><button type="button" class="btn" data-dialoog-sluit>Sluiten</button></div>
    </div>
  </dialog>
  ${voorbeeld ? `<details class="uitklap licht"><summary>Vorige uitkomst</summary><pre class="codeblok">${e(voorbeeld)}</pre></details>` : ''}
</section>
<section class="card form"><h2>PDF's in Reeleezee</h2>${rlzPdfKaart()}
  ${appInstelling('rlz_laatste') ? `<details class="uitklap licht"><summary>Laatste verzending naar Reeleezee (wat de app stuurde en wat Reeleezee terugstuurde)</summary><pre class="codeblok">${e(appInstelling('rlz_laatste'))}</pre></details>` : ''}
</section>` : ''}
</div>`;
}

// ---------------------------------------------------------------- pagina's
const DOC_NAAM = Object.fromEntries(DOC_SOORTEN);
function getalNl(n, dec = 2) {
  return Number(n || 0).toLocaleString('nl-NL', { minimumFractionDigits: 0, maximumFractionDigits: dec });
}
function regelsTabelHtml(regels) {
  return `<div class="tablewrap"><table class="table klaar-regels"><thead><tr><th>Datum</th><th>Omschrijving</th><th class="num">Aantal</th><th class="num">Prijs</th><th class="num">Bedrag</th></tr></thead><tbody>${regels
    .map((r) => {
      const [eerste, ...rest] = String(r.omschrijving || '').split('\n');
      return `<tr><td class="nowrap">${datumNl(r.datum)}</td><td>${e(eerste)}${rest.length ? `<br><span class="muted small">${rest.map(e).join('<br>')}</span>` : ''}</td>
      <td class="num nowrap">${getalNl(r.aantal)} ${e(r.eenheid || '')}</td><td class="num nowrap${r.prijs ? '' : ' fout-tekst'}">${r.prijs ? euro(r.prijs) : 'geen prijs'}</td><td class="num nowrap">${euro(r2(r.aantal * r.prijs))}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}
function klaarItemHtml(x, magMaken, klantId) {
  const docs = x.docs && x.docs.length
    ? x.docs.map((d) => `<span class="badge b-ok">${e(DOC_NAAM[d.soort] || d.soort)}${d.n > 1 ? ` ×${d.n}` : ''}</span>`).join(' ')
    : x.soort === 'oudeRit' ? '' : '<span class="badge b-warn">geen documenten</span>';
  const kop = x.link ? `<a href="${e(x.link)}"><b>${e(x.titel)}</b></a>` : `<b>${e(x.titel)}</b>`;
  const knop = magMaken
    ? `<form method="post" action="/facturatie/maken-rit" class="inline-form"><input type="hidden" name="rit_id" value="${e(x.rit_id)}"><input type="hidden" name="klant_id" value="${e(klantId || '')}"><input type="hidden" name="terug" value="klaar">${x.zending_id ? `<input type="hidden" name="zending_id" value="${e(x.zending_id)}">` : ''}${x.zending_ids ? '<input type="hidden" name="alleen_klant" value="1">' : ''}<button class="btn primary sm"${x.zonderPrijs ? ' data-confirm="Op deze factuur staat een regel zonder prijs of aantal. Toch een concept maken?"' : ''}>${icoon('plus')}Factuur maken</button></form>`
    : '';
  const buitenId = x.zending_ids ? x.zending_ids.join(',') : x.rit_id;
  const buiten = magMaken
    ? `<a class="btn ghost sm" href="/facturatie/buiten-app?bron=${x.zending_ids ? 'zending' : 'rit'}&amp;id=${encodeURIComponent(buitenId)}">${icoon('check')}Al gefactureerd</a>`
    : '';
  const apart =
    magMaken && x.zendingenApart
      ? `<details class="klaar-detail"><summary>Liever per zending een aparte factuur</summary><div style="padding:6px 0">${x.zendingenApart
          .map((z) => `<form method="post" action="/facturatie/maken-rit" class="inline-form" style="margin:3px 0"><input type="hidden" name="rit_id" value="${e(x.rit_id)}"><input type="hidden" name="klant_id" value="${e(klantId || '')}"><input type="hidden" name="terug" value="klaar"><input type="hidden" name="zending_id" value="${e(z.id)}"><button class="btn ghost sm">${icoon('plus')}Aparte factuur: ${e(z.tekst)}</button></form>`)
          .join('')}</div></details>`
      : '';
  return `<div class="klaar-item">
  <div class="klaar-info">
    <div class="klaar-titel">${kop} <span class="muted">· ${datumNl(x.datum)}</span>${x.zonderPrijs ? ' <span class="badge b-warn">prijs ontbreekt</span>' : ''}</div>
    <div class="small">${[x.traject ? e(x.traject) : '', e(x.prijsSoort), x.referentie ? `Uw ref.: <b>${e(x.referentie)}</b>` : '<span class="muted">geen referentie</span>'].filter(Boolean).join(' · ')}</div>
    ${docs ? `<div class="klaar-docs">${docs}</div>` : ''}
  </div>
  <div class="klaar-bedrag">${euro(x.bedrag)}</div>
  <div class="klaar-knop">${knop}${buiten}</div>
  <details class="klaar-detail"><summary>Factuurregels (${x.regels.length})</summary>${regelsTabelHtml(x.regels)}</details>
  ${apart}
</div>`;
}
function klaarVerzamelHtml(v, magMaken, klantId) {
  const dagen = v.items.filter((x) => x.soort === 'dag');
  const oud = v.items.filter((x) => x.soort === 'oudeRit');
  const omschr = [dagen.length ? `${dagen.length} ${dagen.length === 1 ? 'dag' : 'dagen'} uren zonder rit` : '', oud.length ? `${oud.length} oude ${oud.length === 1 ? 'rit' : 'ritten'} (van vóór de ritregistratie)` : '']
    .filter(Boolean)
    .join(' + ');
  const dagTabel = dagen.length
    ? `<div class="tablewrap"><table class="table klaar-regels"><thead><tr><th>Datum</th><th>Chauffeur</th><th>Traject</th><th class="num">Uren</th><th class="num">Km</th><th>Tariefafspraak</th><th class="num">Bedrag</th>${magMaken ? '<th></th>' : ''}</tr></thead><tbody>${dagen
        .map(
          (d) => `<tr><td class="nowrap">${datumNl(d.datum)}</td><td>${e(d.chauffeur || '')}</td><td>${e(d.traject || '—')}</td><td class="num">${getalNl(d.uren)}</td><td class="num">${getalNl(d.km, 0)}</td>
      <td>${d.tarief ? e(d.tarief) : '<span class="fout-tekst">geen tariefafspraak</span>'}</td><td class="num nowrap">${euro(d.bedrag)}</td>${
            magMaken
              ? `<td><a class="btn ghost sm" href="/facturatie/buiten-app?bron=opdracht&amp;id=${encodeURIComponent(d.id)}">Al gefactureerd</a></td>`
              : ''
          }</tr>`
        )
        .join('')}</tbody></table></div>`
    : '';
  const knop = magMaken && klantId
    ? `<form method="post" action="/facturatie/maken-verzamel" class="inline-form"><input type="hidden" name="klant_id" value="${e(klantId)}"><button class="btn primary sm"${v.zonderPrijs ? ' data-confirm="Op deze verzamelfactuur staan regels zonder prijs. Toch een concept maken?"' : ''}>${icoon('plus')}Verzamelfactuur maken</button></form>`
    : '';
  const buiten = magMaken && klantId
    ? `<a class="btn ghost sm" href="/facturatie/buiten-app?bron=verzamel&amp;id=${encodeURIComponent(klantId)}">${icoon('check')}Al gefactureerd</a>`
    : '';
  return `<div class="klaar-item">
  <div class="klaar-info">
    <div class="klaar-titel"><b>Verzamelfactuur</b>${v.zonderPrijs ? ` <span class="badge b-warn">${v.zonderPrijs} zonder prijs</span>` : ''}</div>
    <div class="small">${e(omschr)}</div>
  </div>
  <div class="klaar-bedrag">${euro(v.bedrag)}</div>
  <div class="klaar-knop">${knop}${buiten}</div>
  <details class="klaar-detail"><summary>Dagen en factuurregels (${v.regels.length})</summary>${dagTabel}${regelsTabelHtml(v.regels)}</details>
</div>`;
}
function klaarKlantHtml(g, magMaken) {
  const alles = magMaken && g.klant_id && g.facturen > 1
    ? `<form method="post" action="/facturatie/maken" class="inline-form"><input type="hidden" name="klant_id" value="${e(g.klant_id)}"><button class="btn sm">${icoon('plus')}Alle ${g.facturen} facturen maken</button></form>`
    : '';
  return `<section class="card klaar-klant">
  <div class="card-head"><div><h2>${g.klant_id ? `<a href="/planner/klanten/${e(g.klant_id)}">${e(g.klant_naam)}</a>` : e(g.klant_naam)}</h2>
    <div class="muted small">${g.facturen} ${g.facturen === 1 ? 'factuur' : 'facturen'} · ${euro(g.bedrag)} excl. btw</div></div>${alles}</div>
  ${g.klant_id ? '' : '<div class="flash error">Koppel eerst een klant aan deze rit of dag; zonder klant kan er geen factuur gemaakt worden.</div>'}
  ${g.items.map((x) => klaarItemHtml(x, magMaken && !!g.klant_id, g.klant_id)).join('')}
  ${g.verzamel ? klaarVerzamelHtml(g.verzamel, magMaken, g.klant_id) : ''}
</section>`;
}

function pagOverzicht(gebruiker, url, h) {
  const tab = url.searchParams.get('tab') || '';
  const klaar = klaarItems(h);
  const telling = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM facturen GROUP BY status').all().map((r) => [r.status, r.n]));
  const vandaag = huidigeDatum();
  // Openstaand (V119): facturen én creditfacturen (negatief), zoals Reeleezee. Is het
  // restbedrag uit Reeleezee bekend (deels betaald), dan dat bedrag.
  const open = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN rlz_open IS NOT NULL AND rlz_rlzstatus IS NOT NULL THEN rlz_open ELSE bedrag_incl END), 0) AS b, COUNT(*) AS n,
              SUM(CASE WHEN soort = 'credit' THEN 1 ELSE 0 END) AS credits
       FROM facturen WHERE status IN ('verstuurd', 'definitief') AND nummer IS NOT NULL`
    )
    .get();
  const vervallen = db
    .prepare("SELECT COALESCE(SUM(bedrag_incl), 0) AS b, COUNT(*) AS n FROM facturen WHERE status = 'verstuurd' AND soort = 'factuur' AND vervaldatum < ?")
    .get(vandaag);
  const klaarBedrag = r2(klaar.reduce((t, g) => t + g.bedrag, 0));
  const actief = tab || (klaar.length ? 'klaar' : 'open');
  const subtabs = [
    ['klaar', `Klaar om te factureren (${klaar.reduce((t, g) => t + g.facturen, 0)})`],
    ['concept', `Concepten (${(telling.concept || 0) + (telling.ter_goedkeuring || 0)})`],
    ['open', `Open (${open.n})`],
    ['betaald', 'Betaald'],
    ['alle', 'Alle'],
  ];
  const magMaken = kan(gebruiker, 'facturatie', BEWERKEN);
  let inhoud = '';
  if (actief === 'klaar') {
    inhoud = klaar.length
      ? `<p class="muted small klaar-uitleg">Elke rit wordt een eigen factuur (bij groupage één factuur per klant, met alle zendingen van die klant op de rit). Dagen die zonder rit zijn geregistreerd gaan per klant samen op één verzamelfactuur. Klik op <b>Factuurregels</b> om te zien wat er op de factuur komt.</p>
${klaar.map((g) => klaarKlantHtml(g, magMaken)).join('')}`
      : `<div class="card"><div class="empty">Er staat niets klaar. Zet een afgeronde rit klaar met de knop <b>Klaarzetten voor facturatie</b> op de rit (of in <a href="/rit?tab=afgerond">Ritten → Afgerond</a>).</div></div>`;
  } else {
    const filter =
      actief === 'concept'
        ? "f.status IN ('concept', 'ter_goedkeuring')"
        : actief === 'open'
          ? "f.status IN ('verstuurd', 'definitief') AND f.nummer IS NOT NULL"
          : actief === 'betaald'
            ? "f.status = 'betaald'"
            : '1 = 1';
    // Zoeken per kolom (V119) bij Open, Betaald en Alle.
    const metZoek = ['open', 'betaald', 'alle'].includes(actief);
    const zp = (k) => String(url.searchParams.get(k) || '').trim().slice(0, 60);
    const z = { nr: zp('z_nr'), klant: zp('z_klant'), datum: zp('z_fd'), verval: zp('z_vd'), bedrag: zp('z_bedrag'), status: zp('z_status') };
    const extra = [];
    const args = [];
    if (metZoek) {
      const like = (x) => `%${x.replace(/[%_]/g, '')}%`;
      if (z.nr) {
        extra.push("(COALESCE(f.nummer, '') LIKE ? OR COALESCE(f.rlz_boekstuk, '') LIKE ? OR COALESCE(f.uw_referentie, '') LIKE ?)");
        args.push(like(z.nr), like(z.nr), like(z.nr));
      }
      if (z.klant) {
        extra.push("(COALESCE(k.naam, '') LIKE ? OR COALESCE(f.klant_snapshot, '') LIKE ?)");
        args.push(like(z.klant), like(z.klant));
      }
      const datumZoek = (kol, x) => {
        extra.push(`(strftime('%d-%m-%Y', ${kol}) LIKE ? OR COALESCE(${kol}, '') LIKE ?)`);
        args.push(like(x), like(x));
      };
      if (z.datum) datumZoek('f.factuurdatum', z.datum);
      if (z.verval) datumZoek('f.vervaldatum', z.verval);
      if (z.bedrag) {
        const b = z.bedrag.replace(/[€\s]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
        extra.push("(printf('%.2f', f.bedrag_incl) LIKE ? OR printf('%.2f', ABS(f.bedrag_incl)) LIKE ?)");
        args.push(like(b), like(b));
      }
      const STATUS_ZOEK = {
        verstuurd: "f.status = 'verstuurd'",
        definitief: "f.status = 'definitief'",
        betaald: "f.status = 'betaald'",
        concept: "f.status IN ('concept', 'ter_goedkeuring')",
        vervallen: "f.status = 'verstuurd' AND f.soort = 'factuur' AND f.vervaldatum < date('now')",
        factuur: "f.soort = 'factuur'",
        credit: "f.soort = 'credit'",
        reeleezee: "f.herkomst = 'reeleezee'",
      };
      if (STATUS_ZOEK[z.status]) extra.push(`(${STATUS_ZOEK[z.status]})`);
    }
    const zoekt = extra.length > 0;
    const lijst = db
      .prepare(
        `SELECT f.*, k.naam AS klant_naam FROM facturen f LEFT JOIN klanten k ON k.id = f.klant_id
         WHERE ${filter}${zoekt ? ` AND ${extra.join(' AND ')}` : ''} ORDER BY COALESCE(f.nummer, '99999999') DESC, f.aangemaakt_op DESC LIMIT 300`
      )
      .all(...args);
    const zi = (naam, w, ph, cls = '') => `<input type="search" form="factuurzoek" name="${naam}" value="${e(w)}" placeholder="${e(ph)}" class="kolomzoek${cls}" aria-label="Zoek ${e(ph)}">`;
    const statusOpties = [['', 'Alle'], ['verstuurd', 'Verstuurd'], ['definitief', 'Definitief'], ['betaald', 'Betaald'], ['vervallen', 'Vervallen'], ['factuur', 'Facturen'], ['credit', 'Credits'], ['reeleezee', 'Uit Reeleezee']];
    const zoekRij = metZoek
      ? `<tr class="kolomzoek-rij"><th>${zi('z_nr', z.nr, 'Nummer')}</th><th>${zi('z_klant', z.klant, 'Klant')}</th><th>${zi('z_fd', z.datum, 'dd-mm-jjjj')}</th><th class="hide-m">${zi('z_vd', z.verval, 'dd-mm-jjjj')}</th><th class="num">${zi('z_bedrag', z.bedrag, 'Bedrag', ' num')}</th>
        <th><select form="factuurzoek" name="z_status" class="kolomzoek" data-filter-submit aria-label="Zoek op status">${statusOpties.map(([k, l]) => `<option value="${k}"${z.status === k ? ' selected' : ''}>${l}</option>`).join('')}</select></th></tr>`
      : '';
    const zoekForm = metZoek
      ? `<form id="factuurzoek" method="get" action="/facturatie" class="kolomzoek-form" data-geen-annuleer><input type="hidden" name="tab" value="${e(actief)}"><button type="submit" hidden>Zoeken</button></form>
        <p class="small muted kolomzoek-info" id="kolomzoek-info">${zoekt ? `${lijst.length === 300 ? 'Meer dan 300' : lijst.length} gevonden · <a href="/facturatie?tab=${e(actief)}">Zoekvelden wissen</a>` : ''}</p>`
      : '';
    inhoud = lijst.length || zoekt
      ? `${zoekForm}<div class="card flush tablewrap"><table class="table">
  <thead><tr><th>Nummer</th><th>Klant</th><th>Datum</th><th class="hide-m">Vervaldatum</th><th class="num">Bedrag incl.</th><th>Status</th></tr>${zoekRij}</thead>
  <tbody id="factuur-rijen">${lijst.length ? '' : '<tr><td colspan="6" class="muted">Niets gevonden met deze zoekvelden.</td></tr>'}${lijst
    .map(
      (f) => `<tr class="link" data-href="/facturatie/${e(f.id)}">
    <td><b>${e(f.nummer || 'Concept')}</b>${f.soort === 'credit' ? ' <span class="badge b-dark">Credit</span>' : ''}${f.herkomst === 'reeleezee' ? ' <span class="badge" title="Gemaakt in Reeleezee">RLZ</span>' : ''}</td>
    <td>${e(f.klant_naam || klantVoorFactuur(f).naam)}</td><td>${datumNl(f.factuurdatum) || datumNl(f.aangemaakt_op)}</td>
    <td class="hide-m">${f.soort === 'credit' ? '—' : datumNl(f.vervaldatum) || '—'}</td><td class="num">${euro(f.bedrag_incl)}</td><td>${statusBadge(f)}${f.rlz_boekstuk ? `<br><small class="muted" title="Reeleezee: ${e(rlzStatusTekst(f))}">${e(f.rlz_boekstuk)}</small>` : f.rlz_status === 'verwijderd' ? '<br><small class="muted">niet in Reeleezee</small>' : ''}</td></tr>`
    )
    .join('')}</tbody></table></div>`
      : `<div class="card"><div class="empty">Geen facturen in deze lijst.</div></div>`;
  }
  const klanten = db.prepare("SELECT id, naam, gearchiveerd FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' AND gearchiveerd = 0 ORDER BY naam").all();
  return `<div class="pagehead"><div><h1>Facturatie</h1><p>Verkoopfacturen maken, versturen en volgen.</p></div>
  ${
    magMaken
      ? `<div class="actions"><details class="uitklap-knop"><summary class="btn">${icoon('plus')}Losse factuur</summary>
    <form method="post" action="/facturatie/los" class="card form uitklap-paneel">
      <label class="f">Klant<select name="klant_id" required><option value="">— Kies klant —</option>${klanten.map((k) => `<option value="${e(k.id)}">${e(k.naam)}</option>`).join('')}</select></label>
      <button class="btn primary">Concept maken</button></form></details>
    <details class="uitklap-knop"><summary class="btn">${icoon('download')}XML exporteren</summary>
    <form method="get" action="/facturatie/xml-export" class="card form uitklap-paneel">
      <p class="hint" style="margin:0">Alle definitieve facturen (en creditfacturen) met een factuurdatum in deze periode als XML in één zip.</p>
      <label class="f">Formaat<select name="formaat"><option value="reeleezee">Voor Reeleezee (importeren bij Inkomsten → Facturen)</option><option value="ubl">E-factuur UBL 2.1 (voor klanten)</option></select></label>
      <label class="f">Van<input type="date" name="van" value="${huidigeDatum().slice(0, 8)}01" required></label>
      <label class="f">Tot en met<input type="date" name="tot" value="${huidigeDatum()}" required></label>
      <button class="btn primary">${icoon('download')}Zip downloaden</button></form></details>
    ${rlz.rlzIngesteld() ? `<form method="post" action="/facturatie/rlzsync" class="inline-form"><button class="btn" title="Haalt nieuwe facturen, status, boekstuknummers en PDF's op uit Reeleezee">Sync met Reeleezee</button></form>` : ''}</div>`
      : ''
  }</div>
${tabs('facturen', gebruiker)}
${(() => {
  if (!rlz.rlzIngesteld()) return '';
  const st = rlzImportStand();
  if (rlzImportBezig()) return `<div class="flash info">Sync met Reeleezee loopt: ${st.gevonden || 0} facturen in Reeleezee, ${st.nieuw || 0} opgehaald${st.metPdf ? ` (${st.metPdf} met PDF)` : ''}, ${st.gekoppeld || 0} gekoppeld. Ververs de pagina voor de voortgang.</div>`;
  if (!st.klaar) return '';
  const wanneer = new Date(st.klaar).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `<p class="small muted">Laatste sync met Reeleezee ${wanneer}: ${st.nieuw} opgehaald${st.metPdf ? ` (${st.metPdf} met PDF)` : ''}, ${st.gekoppeld} gekoppeld.${(st.fouten || []).length ? ` <span title="${e(st.fouten.join(' | '))}">${st.fouten.length} niet gelukt (wijs aan voor details).</span>` : ''}</p>`;
})()}
${flash(url)}
${(() => {
  const n = db.prepare("SELECT COUNT(*) AS n FROM opdrachten WHERE factuur_status = 'open' AND status = 'afgerond' AND rit_id IS NULL AND factuur_id IS NULL").get().n;
  return n ? `<div class="flash info" style="margin-bottom:14px">${n} urenregel${n === 1 ? '' : 's'} op klanten ${n === 1 ? 'wacht' : 'wachten'} op vrijgeven. <a href="/facturatie/vrijgeven">Naar Uren &amp; ritten vrijgeven →</a></div>` : '';
})()}
<div class="grid g4 kpis">
  <a class="card kpi" href="/facturatie?tab=klaar"><div class="label">Klaar om te factureren</div><div class="value">${euro(klaarBedrag)}</div><div class="sub">${klaar.reduce((t, g) => t + g.facturen, 0)} factu(u)r(en) voor ${klaar.length} klant(en), excl. btw</div></a>
  <a class="card kpi" href="/facturatie?tab=concept"><div class="label">Concepten</div><div class="value">${(telling.concept || 0) + (telling.ter_goedkeuring || 0)}</div><div class="sub">${telling.ter_goedkeuring || 0} ter goedkeuring</div></a>
  <a class="card kpi" href="/facturatie?tab=open"><div class="label">Openstaand</div><div class="value">${euro(open.b)}</div><div class="sub">${open.n - (open.credits || 0)} factu(u)r(en)${open.credits ? ` en ${open.credits} creditfactu(u)r(en)` : ''}, incl. btw</div></a>
  <a class="card kpi${vervallen.n ? ' kpi-let' : ''}" href="/facturatie?tab=open"><div class="label">Vervallen</div><div class="value">${euro(vervallen.b)}</div><div class="sub">${vervallen.n} over de vervaldatum</div></a>
</div>
<div class="tabs subtabs">${subtabs.map(([k, l]) => `<a href="/facturatie?tab=${k}" class="${k === actief ? 'active' : ''}">${l}</a>`).join('')}</div>
${inhoud}`;
}

function grootboekOpties(gekozen, soort = 'omzet') {
  const lijst = db.prepare('SELECT * FROM grootboekrekeningen WHERE actief = 1 OR id = ? ORDER BY nummer').all(gekozen || 0);
  const groepen = [
    ['omzet', 'Omzet'],
    ['kosten', 'Kosten'],
    ['balans', 'Balans'],
  ];
  return (
    `<option value="">—</option>` +
    groepen
      .map(([s, l]) => {
        const items = lijst.filter((g) => g.soort === s);
        if (!items.length) return '';
        return `<optgroup label="${l}">${items.map((g) => `<option value="${g.id}" ${g.id === gekozen ? 'selected' : ''}>${e(g.nummer)} ${e(g.naam)}</option>`).join('')}</optgroup>`;
      })
      .join('')
  );
}
function btwOpties(gekozen) {
  return Object.entries(BTW)
    .filter(([k]) => k !== 'vrij')
    .map(([k, v]) => `<option value="${k}" ${k === gekozen ? 'selected' : ''}>${v.label}</option>`)
    .join('');
}

function regelRijHtml(r = {}, bewerkbaar = true) {
  if (!bewerkbaar) {
    return `<tr><td>${datumNl(r.datum) || ''}</td><td>${e(r.omschrijving)}${r.referentie ? `<div class="small muted">Ref.: ${e(r.referentie)}</div>` : ''}${r.bron_type ? ` <span class="badge">${r.bron_type === 'rit' ? 'Rit' : r.bron_type === 'zending' ? 'Zending' : 'Uren'}</span>` : ''}</td>
      <td class="num">${e(String(r.aantal).replace('.', ','))} ${e(r.eenheid || '')}</td><td class="num">${euro(r.prijs)}</td>
      <td>${e((BTW[r.btw_code] || BTW.hoog).label)}</td><td class="hide-m small muted">${e(r.grootboek_nummer || '')}</td><td class="num"><b>${euro(r.bedrag_excl)}</b></td></tr>`;
  }
  return `<tr class="factuurregel">
    <td data-label="Datum"><input type="hidden" name="regel_id" value="${e(r.id || '')}"><input type="date" name="regel_datum" value="${e(r.datum || '')}">${r.bron_type ? `<div><span class="badge">${r.bron_type === 'rit' ? 'Rit' : r.bron_type === 'zending' ? 'Zending' : 'Uren'}</span></div>` : ''}</td>
    <td data-label="Omschrijving"><textarea name="regel_omschrijving" rows="2" required>${e(r.omschrijving || '')}</textarea><input type="text" name="regel_referentie" value="${e(r.referentie || '')}" maxlength="100" placeholder="Referentie van deze regel" class="regel-ref"></td>
    <td data-label="Aantal"><input type="text" inputmode="decimal" name="regel_aantal" value="${e(r.aantal != null ? String(r.aantal).replace('.', ',') : '1')}" class="smal"></td>
    <td data-label="Eenheid"><input type="text" name="regel_eenheid" value="${e(r.eenheid || '')}" class="smal" list="eenheden"></td>
    <td data-label="Prijs"><input type="text" inputmode="decimal" name="regel_prijs" value="${e(r.prijs != null ? String(r.prijs).replace('.', ',') : '')}" class="smal${r.id && !r.prijs ? ' leegprijs' : ''}"></td>
    <td data-label="Btw"><select name="regel_btw">${btwOpties(r.btw_code || 'hoog')}</select></td>
    <td data-label="Grootboek"><select name="regel_grootboek">${grootboekOpties(r.grootboek_id)}</select></td>
    <td data-label="Bedrag" class="num" data-regelbedrag>${r.id ? euro(r.bedrag_excl) : ''}</td>
    <td>${r.id ? `<label class="check" title="Regel verwijderen"><input type="checkbox" name="regel_wis" value="${e(r.id)}"> wis</label>` : ''}</td>
  </tr>`;
}

function pagFactuur(f, gebruiker, url) {
  const regels = haalRegels(f.id);
  const klant = klantVoorFactuur(f);
  const t = berekenTotalen(regels);
  const concept = f.status === 'concept';
  const magBewerken = kan(gebruiker, 'facturatie', BEWERKEN);
  const goedkeurders = goedkeurderIds();
  const akkoord = db.prepare('SELECT g.gebruiker_id, u.naam, g.goedgekeurd_op FROM factuur_goedkeuringen g JOIN gebruikers u ON u.id = g.gebruiker_id WHERE g.factuur_id = ?').all(f.id);
  const akkoordIds = new Set(akkoord.map((a) => a.gebruiker_id));
  const ikKeur = goedkeurders.includes(gebruiker.id);
  const logboek = db.prepare('SELECT * FROM factuur_log WHERE factuur_id = ? ORDER BY id DESC LIMIT 50').all(f.id);
  const creditVan = f.credit_van_id ? haalFactuur(f.credit_van_id) : null;
  const credits = db.prepare("SELECT id, nummer, status FROM facturen WHERE credit_van_id = ?").all(f.id);
  const naar = splitsAdressen(klant.factuur_email || klant.email);
  const mist = f.nummer ? [] : ontbrekendeGegevens(f, adresAangevuld(db.prepare('SELECT * FROM klanten WHERE id = ?').get(f.klant_id)));

  // ---- Acties ----
  const knoppen = [];
  const form = (actie, label, cls = 'btn', extra = '', bevestig = '') =>
    `<form method="post" action="/facturatie/${e(f.id)}/${actie}"${bevestig ? ` data-confirm="${e(bevestig)}"` : ''}>${extra}<button class="${cls} block">${label}</button></form>`;
  if (magBewerken && concept) {
    if (goedkeurders.length) knoppen.push(form('aanbieden', 'Ter goedkeuring aanbieden', 'btn primary', '', 'Factuur ter goedkeuring aanbieden?'));
    else knoppen.push(form('versturen', `${icoon('check')}Versturen`, 'btn btn-start', '', `Factuur definitief maken (nummer toekennen) en versturen naar ${naar.join(', ') || 'de klant'}?`) + '<p class="hint" style="margin:0">Krijgt een factuurnummer en gaat met PDF en XML (UBL) naar de klant en Reeleezee.</p>');
    if (!goedkeurders.length) knoppen.push(form('definitief', 'Definitief maken zonder versturen', 'btn', '', 'Factuur definitief maken (nummer toekennen) zonder hem te mailen? Daarna kun je de PDF en de XML downloaden en later alsnog versturen.'));
  }
  if (f.status === 'ter_goedkeuring') {
    if (ikKeur && !akkoordIds.has(gebruiker.id) && magBewerken) knoppen.push(form('goedkeuren', `${icoon('check')}Goedkeuren`, 'btn btn-start', '', 'Factuur goedkeuren? Na de laatste goedkeuring gaat hij automatisch naar de klant.'));
    if (magBewerken && (ikKeur || f.aangemaakt_door === gebruiker.id || kan(gebruiker, 'facturatie', BEHEER))) {
      knoppen.push(
        `<form method="post" action="/facturatie/${e(f.id)}/terugsturen" class="form"><label class="f">Reden (optioneel)<input type="text" name="reden" maxlength="300"></label><button class="btn block">Terugsturen naar concept</button></form>`
      );
    }
  }
  // Opnieuw naar alleen de klant (V102): ook voor facturen uit Reeleezee.
  const naarKlantHtml =
    f.nummer && magBewerken && ['verstuurd', 'betaald', 'definitief'].includes(f.status)
      ? `<details class="uitklap licht"><summary>${icoon('stuur')}Opnieuw naar klant sturen</summary>
<form method="post" action="/facturatie/${e(f.id)}/naarklant" class="form" style="padding:8px 12px 12px">
  <label class="f">Naar (e-mailadres, meerdere met een komma)<input type="text" name="naar" value="${e(naar.join(', '))}" required maxlength="500"></label>
  <label class="check"><input type="checkbox" name="cc" value="1"${inst('vaste_cc') ? ' checked' : ''}> Kopie naar vaste cc${inst('vaste_cc') ? ` (${e(inst('vaste_cc'))})` : ''}</label>
  <p class="hint" style="margin:4px 0">Gaat alleen naar de klant, met de PDF${f.herkomst === 'reeleezee' ? ' uit Reeleezee' : ' en de XML (UBL)'}. Nummer, status en Reeleezee blijven ongewijzigd.</p>
  <button class="btn block">Versturen naar klant</button>
</form></details>`
      : '';
  if (f.status === 'definitief' && magBewerken) knoppen.push(form('versturen', 'Opnieuw versturen', 'btn primary'));
  if (naarKlantHtml) knoppen.push(naarKlantHtml);
  if ((f.status === 'verstuurd' || f.status === 'definitief') && magBewerken) {
    knoppen.push(
      `<form method="post" action="/facturatie/${e(f.id)}/betaald" class="form"><label class="f">Betaald op<input type="date" name="datum" value="${huidigeDatum()}"></label><button class="btn block">${icoon('check')}Markeren als betaald</button></form>`
    );
  }
  if (f.status === 'betaald' && magBewerken) knoppen.push(form('open', 'Terug naar open'));
  if (f.nummer && magBewerken && rlz.rlzIngesteld() && (f.rlz_id || f.rlz_poging_id)) knoppen.push(form('rlzstatus', 'Status uit Reeleezee ophalen', 'btn ghost'));
  if (f.nummer && magBewerken && rlz.rlzIngesteld()) {
    const staatErIn = !!f.rlz_id;
    knoppen.push(
      form(
        'rlzapi',
        staatErIn || f.rlz_status === 'verwijderd' ? 'Opnieuw naar Reeleezee (API)' : 'Naar Reeleezee (API)',
        staatErIn ? 'btn ghost' : 'btn primary',
        '',
        staatErIn ? 'Deze factuur staat al in Reeleezee. Opnieuw sturen kan alleen als hij daar verwijderd is (de app controleert dat eerst) of nog een concept is. Doorgaan?' : ''
      )
    );
  }
  if (f.nummer && magBewerken && splitsAdressen(inst('reeleezee_inbox')).length) {
    knoppen.push(form('reeleezee', f.reeleezee_op ? 'Opnieuw naar Reeleezee' : 'Naar Reeleezee sturen', f.reeleezee_op ? 'btn ghost' : 'btn', '', f.reeleezee_op ? 'Deze factuur is al naar Reeleezee gestuurd. Toch nog een keer?' : ''));
  }
  if (f.nummer && f.soort === 'factuur' && kan(gebruiker, 'facturatie', BEHEER) && creditRuimte(f) >= 0.01) {
    knoppen.push(
      `<details class="uitklap licht"><summary>Crediteren</summary><form method="post" action="/facturatie/${e(f.id)}/crediteren" class="form" style="padding:0 14px 14px">
        <p class="hint">Maakt een conceptcreditfactuur met dezelfde regels (negatief). Pas hem aan voor een gedeeltelijke credit.</p>
        <label class="check"><input type="checkbox" name="vrijgeven" value="1"> Volledig gecrediteerde ritten en uren daarna opnieuw vrijgeven om te factureren</label>
        <button class="btn block">Creditfactuur maken</button></form></details>`
    );
  }
  if (concept && magBewerken) knoppen.push(form('wissen', `${icoon('trash')}Concept verwijderen`, 'btn ghost danger', '', 'Concept verwijderen? De ritten en uren gaan terug naar "vrijgegeven".'));

  const goedkeuringHtml = !['concept', 'ter_goedkeuring'].includes(f.status)
    ? ''
    : goedkeurders.length
    ? `<div class="small"><b>Goedkeuring door</b><ul class="kale-lijst">${goedkeurders
        .map((id) => {
          const u = db.prepare('SELECT naam FROM gebruikers WHERE id = ?').get(id);
          const a = akkoord.find((x) => x.gebruiker_id === id);
          return `<li>${a ? '✓' : '○'} ${e(u ? u.naam : '?')}${a ? ` <span class="muted">${datumNl(a.goedgekeurd_op)}</span>` : ''}</li>`;
        })
        .join('')}</ul></div>`
    : '<div class="small muted">Geen goedkeuring ingesteld: de factuur gaat direct naar de klant.</div>';

  const bewerk = concept && magBewerken;
  const F = bewerk ? ' form="factuurform"' : '';
  const gegevensHtml = bewerk
    ? `<section class="card form vrij">
    <h2>Factuurgegevens</h2>
    <div class="fgrid">
      <label class="f full">Referentie op de factuur<select name="referentie_niveau"${F}><option value="hoofd"${f.referentie_niveau !== 'regel' ? ' selected' : ''}>Op de voorkant (hoofdniveau)</option><option value="regel"${f.referentie_niveau === 'regel' ? ' selected' : ''}>Per regel (regelniveau)</option></select></label>
      <label class="f">Uw referentie<input type="text" name="uw_referentie" maxlength="100" placeholder="inkoopnummer van de klant" value="${e(f.uw_referentie || '')}"${F}>${f.referentie_niveau === 'regel' ? '<span class="hint">Staat bij "per regel" niet op de voorkant.</span>' : ''}</label>
      <label class="f">Onze referentie<input type="text" name="onze_referentie" maxlength="100" value="${e(f.onze_referentie || '')}"${F}></label>
      <label class="f">Betaaltermijn (dagen)<input type="number" min="0" max="365" name="betaaltermijn" value="${e(f.betaaltermijn)}"${F}></label>
      <label class="f">Taal van de factuur<select name="taal"${F}>${TALEN.map(([k, l]) => `<option value="${k}"${taalCode(f.taal) === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="f full">Opmerking op de factuur<textarea name="opmerking" rows="2" maxlength="1000"${F}>${e(f.opmerking || '')}</textarea></label>
    </div>
  </section>`
    : `<section class="card"><h2>Factuurgegevens</h2><dl class="kv small">
      <dt>Factuurdatum</dt><dd>${datumNl(f.factuurdatum) || '—'}</dd>
      ${f.soort === 'factuur' ? `<dt>Vervaldatum</dt><dd>${datumNl(f.vervaldatum) || '—'}</dd>` : ''}
      <dt>Referentie</dt><dd>${f.referentie_niveau === 'regel' ? 'Per regel' : 'Op de voorkant'}</dd>
      ${f.referentie_niveau !== 'regel' ? `<dt>Uw referentie</dt><dd>${e(f.uw_referentie || '—')}</dd>` : ''}
      <dt>Onze referentie</dt><dd>${e(f.onze_referentie || '—')}</dd>
      <dt>Taal</dt><dd>${e((TALEN.find(([k]) => k === taalCode(f.taal)) || [])[1] || 'Nederlands')}</dd>
      ${f.opmerking ? `<dt>Opmerking</dt><dd>${e(f.opmerking)}</dd>` : ''}
    </dl></section>`;

  const regelsHtml = bewerk
    ? `<form method="post" action="/facturatie/${e(f.id)}/opslaan" class="form vrij" id="factuurform">
  <section class="card flush">
    <div class="card-head" style="padding:16px 18px 0"><h2>Regels</h2><button type="button" class="btn sm" data-regel-toevoegen>${icoon('plus')}Regel</button></div>
    <div class="tablewrap"><table class="table factuurregels-tabel">
      <thead><tr><th>Datum</th><th>Omschrijving</th><th>Aantal</th><th>Eenheid</th><th>Prijs</th><th>Btw</th><th>Grootboek</th><th class="num">Bedrag</th><th></th></tr></thead>
      <tbody data-regels>${regels.map((r) => regelRijHtml(r)).join('')}</tbody>
    </table></div>
    <template data-regel-sjabloon>${regelRijHtml({ btw_code: btwCodeVoorKlant(klant, 'hoog'), grootboek_id: grootboekOpNummer('8000')?.id })}</template>
    <datalist id="eenheden"><option value="rit"><option value="uur"><option value="km"><option value="pallet"><option value="st"></datalist>
    <div class="regels-voet"><button class="btn primary">Opslaan</button><span class="hint">Vink "wis" aan om een regel te verwijderen; de rit of uren komen dan terug bij Vrijgeven.</span></div>
  </section>
</form>`
    : `<section class="card flush"><div class="card-head" style="padding:16px 18px 0"><h2>Regels</h2></div><div class="tablewrap"><table class="table">
  <thead><tr><th>Datum</th><th>Omschrijving</th><th class="num">Aantal</th><th class="num">Prijs</th><th>Btw</th><th class="hide-m">Grootboek</th><th class="num">Bedrag</th></tr></thead>
  <tbody>${regels.map((r) => regelRijHtml(r, false)).join('')}</tbody></table></div></section>`;

  return `<div class="crumbs"><a href="/facturatie">Facturatie</a> / ${e(factuurTitel(f))}</div>
<div class="pagehead"><div><h1>${e(factuurTitel(f))} ${statusBadge(f)}${f.herkomst === 'reeleezee' ? ' <span class="badge b-blue">uit Reeleezee</span>' : ''}</h1>
  <p>${e(klant.naam || '')}${f.factuurdatum ? ` · ${datumNl(f.factuurdatum)}` : ''}${f.vervaldatum && f.soort === 'factuur' ? ` · vervalt ${datumNl(f.vervaldatum)}` : ''}${creditVan ? ` · credit op <a href="/facturatie/${e(creditVan.id)}">${e(creditVan.nummer)}</a>` : ''}</p></div>
  <div class="actions"><a class="btn ghost" href="/facturatie?tab=${f.status === 'betaald' ? 'betaald' : ['concept', 'ter_goedkeuring'].includes(f.status) ? 'concept' : 'open'}" data-terug-lijst>← Terug</a><a class="btn" href="/facturatie/${e(f.id)}/pdf"${viewerAttr('pdf', factuurTitel(f))}>${icoon('document')}${f.nummer ? 'PDF' : 'Voorbeeld PDF'}</a>${f.nummer && f.herkomst !== 'reeleezee' && !rlz.rlzIngesteld() ? `<a class="btn primary" href="/facturatie/${e(f.id)}/reeleezeexml" download title="Voor Reeleezee: Inkomsten → Facturen → importeren">${icoon('download')}XML voor Reeleezee</a>` : ''}${f.ubl_bestand ? `<a class="btn" href="/facturatie/${e(f.id)}/ubl" download title="E-factuur (UBL 2.1 / SI-UBL 2.0) voor de klant">${icoon('download')}E-factuur (UBL)</a>` : ''}</div></div>${f.ubl_bestand ? xmlWaarschuwing(f) : ''}
${flash(url)}
${f.verzendfout && f.status === 'definitief' ? `<div class="flash error">Versturen mislukt: ${e(f.verzendfout)}</div>` : ''}
${f.rlz_fout ? `<div class="flash fout">Laatste poging naar Reeleezee (API) mislukt: ${e(f.rlz_fout)}</div>` : ''}${f.nummer && ['verstuurd', 'betaald'].includes(f.status) && !f.reeleezee_op && splitsAdressen(inst('reeleezee_inbox')).length ? '<div class="flash info">Deze factuur is nog niet in de Reeleezee-inbox aangekomen. Gebruik "Naar Reeleezee sturen".</div>' : ''}
${concept && mist.length ? `<div class="flash info">Voor het versturen ontbreekt nog: ${e(mist.join(', '))}. ${kan(gebruiker, 'facturatie', BEHEER) ? '<a href="/facturatie/instellingen">Bedrijfsgegevens</a> · ' : ''}${f.klant_id ? `<a href="/planner/klanten/${e(f.klant_id)}">Klantgegevens</a>` : ''}</div>` : ''}
${credits.length ? `<div class="flash info">Gecrediteerd met ${credits.map((c) => `<a href="/facturatie/${e(c.id)}">${e(c.nummer || 'concept')}</a>`).join(', ')}${f.soort === 'factuur' && f.nummer ? ` · totaal gecrediteerd ${euro(alGecrediteerd(f.id))}${creditRuimte(f) < 0.01 ? ' (volledig)' : `, nog te crediteren ${euro(creditRuimte(f))}`}` : ''}.</div>` : ''}
<div class="factuur-top">
  ${gegevensHtml}
  <section class="card">
    <h2>Klant</h2>
    <div class="small">${e(klant.naam || '')}<br>T.a.v. Crediteurenadministratie${klant.adres ? `<br>${e(klant.adres).replace(/\n/g, '<br>')}` : ''}${klant.postcode || klant.plaats ? `<br>${e([klant.postcode, klant.plaats].filter(Boolean).join(' '))}` : ''}
    <br><span class="muted">Factuur naar:</span> ${naar.length ? e(naar.join(', ')) : '<b style="color:var(--bad)">geen e-mailadres</b>'}
    ${f.verstuurd_op ? `<br><span class="muted">Verstuurd:</span> ${datumNl(f.verstuurd_op)}` : ''}${f.reeleezee_op ? `<br><span class="muted">Naar Reeleezee:</span> ${datumNl(f.reeleezee_op)}` : ''}${f.rlz_id || f.rlz_status === 'verwijderd' ? `<br><span class="muted">Reeleezee:</span> <b>${e(rlzStatusTekst(f) || (f.rlz_status === 'definitief' ? 'Definitief' : 'Concept'))}</b>${f.rlz_boekstuk ? ` · boekstuk ${e(f.rlz_boekstuk)}` : ''}${f.rlz_open !== null && f.rlz_open !== undefined && Number(f.rlz_rlzstatus) === 2 ? ` · nog open ${euro(f.rlz_open)}` : ''}${f.rlz_gecontroleerd ? ` <span class="muted small">(bijgewerkt ${new Date(f.rlz_gecontroleerd).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })})</span>` : ''}` : ''}${f.betaald_op ? `<br><span class="muted">Betaald:</span> ${datumNl(f.betaald_op)}` : ''}</div>
    ${concept && f.klant_id && kan(gebruiker, 'relaties', BEWERKEN) ? `<p style="margin:8px 0 0"><a class="small" href="/planner/klanten/${e(f.klant_id)}#factuurgegevens">Klantgegevens aanpassen</a></p>` : ''}
  </section>
  <section class="card form factuur-acties vrij"><h2>${concept ? 'Versturen' : 'Acties'}</h2>${f.herkomst === 'reeleezee'
    ? `<p class="small muted">Deze factuur is gemaakt in Reeleezee en staat hier alleen om in te zien. Status en betaling komen automatisch uit Reeleezee.</p>${naarKlantHtml}${magBewerken && rlz.rlzIngesteld() && f.rlz_id ? form('rlzstatus', 'Status uit Reeleezee ophalen', 'btn ghost') : ''}`
    : `${goedkeuringHtml}${knoppen.join('') || '<div class="small muted">Geen acties.</div>'}`}</section>
</div>
${regelsHtml}
<section class="card factuur-pdf-kaart">
  <div class="card-head"><h2>${f.nummer ? 'Factuur' : 'Voorbeeld factuur'}</h2><a class="btn sm" href="${e(viewerUrl('pdf', `/facturatie/${f.id}/pdf`, { terug: `/facturatie/${f.id}`, titel: factuurTitel(f) }))}">${icoon('document')}Factuur bekijken</a></div>
  <iframe class="factuur-pdf-frame" src="/facturatie/${e(f.id)}/pdf#view=FitH" title="${e(factuurTitel(f))}" loading="lazy"></iframe>
</section>
<div class="factuur-onder">
  <section class="card"><h2>Logboek</h2><ul class="kale-lijst small">${logboek
    .map((l) => `<li><b>${e(l.actie)}</b>${l.details ? ` – ${e(l.details)}` : ''}<br><span class="muted">${e(l.wie || '')} · ${datumTijdNl(l.op)}</span></li>`)
    .join('') || '<li class="muted">Nog niets.</li>'}</ul></section>
  <section class="card factuur-totalen">
    <div><span>Subtotaal excl. btw</span><b>${euro(t.excl)}</b></div>
    ${t.btwRegels.map((b) => `<div><span>${b.code === 'verlegd' ? 'Btw verlegd' : `Btw ${e(b.label)} over ${euro(b.grondslag)}`}</span><b>${euro(b.btw)}</b></div>`).join('')}
    <div class="totaal"><span>Totaal</span><b>${euro(t.incl)}</b></div>
  </section>
</div>`;
}

// ---- Vrijgeven ----
function pagVrijgeven(gebruiker, url, h) {
  const vandaag = huidigeDatum();
  // Standaard vanaf de oudste regel die nog openstaat (V70), zodat niets buiten beeld valt.
  const oudste = db
    .prepare(
      `SELECT MIN(d) AS d FROM (
         SELECT MIN(r.datum) AS d FROM ritten r WHERE r.factuur_status IN ('open', 'vrijgegeven') AND r.status = 'afgerond' AND r.factuur_id IS NULL AND COALESCE(r.prijs_type, '') != 'groupage'
         UNION ALL
         SELECT MIN(w.datum) FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id
         WHERE o.factuur_status IN ('open', 'vrijgegeven') AND o.status = 'afgerond' AND o.rit_id IS NULL AND o.factuur_id IS NULL)`
    )
    .get().d;
  const standaardVan = plusDagen(vandaag, -62);
  const van = url.searchParams.get('van') || (oudste && oudste < standaardVan ? oudste : standaardVan);
  const tot = url.searchParams.get('tot') || vandaag;
  const klantId = url.searchParams.get('klant') || '';
  const magSchrijven = kan(gebruiker, 'planning', BEWERKEN) || kan(gebruiker, 'facturatie', BEWERKEN);
  const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
  const klantMap = new Map(klanten.map((k) => [k.id, k]));
  const kf = klantId ? ' AND klant_id = ?' : '';
  const kp = klantId ? [klantId] : [];
  const ritten = (status) =>
    db
      .prepare(
        `SELECT r.*, k.naam AS klant_naam FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id
         WHERE r.factuur_status = ? AND r.status = 'afgerond' AND COALESCE(r.prijs_type, '') != 'groupage' AND r.datum BETWEEN ? AND ?${kf.replace('klant_id', 'r.klant_id')} ORDER BY r.datum, r.ritnummer`
      )
      .all(status, van, tot, ...kp)
      .map((r) => ({ ...r, bedrag: regelBedrag(ritRegels(r, klantMap.get(r.klant_id), h)) }));
  const opdrachten = (status) =>
    db
      .prepare(
        `SELECT o.id, o.klant_id, w.datum FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id
         WHERE o.factuur_status = ? AND o.status = 'afgerond' AND o.rit_id IS NULL AND w.datum BETWEEN ? AND ?${kf.replace('klant_id', 'o.klant_id')} ORDER BY w.datum, o.start_tijd`
      )
      .all(status, van, tot, ...kp)
      .map((o) => {
        const info = h.opdrachtFactuurInfo(o.id);
        const regels = opdrachtRegels(info, klantMap.get(o.klant_id));
        return { ...info, bedrag: regelBedrag(regels), zonderPrijs: regels.some((r) => !r.prijs), tariefNaam: info.tarief ? info.tarief.naam : null };
      });

  const ritTabel = (lijst, naam) =>
    lijst.length
      ? `<div class="tablewrap"><table class="table sorteerbaar"><thead><tr>${magSchrijven ? '<th class="chk"><input type="checkbox" data-alles></th>' : ''}<th data-sorteer="tekst" aria-sort="ascending">Datum</th><th data-sorteer="getal">Rit</th><th data-sorteer="tekst">Klant</th><th class="num" data-sorteer="getal">Bedrag</th></tr></thead><tbody>${lijst
          .map(
            (r) => `<tr>${magSchrijven ? `<td class="chk"><input type="checkbox" name="${naam}" value="${e(r.id)}"></td>` : ''}<td data-waarde="${e(r.datum || '')} ${String(r.ritnummer || '').padStart(8, '0')}">${datumNl(r.datum)}</td>
          <td><a href="${r.soort === 'registratie' ? `/rit/${e(r.id)}` : `/planner/ritten/${e(r.id)}/bewerken`}">${e(r.ritnummer || '')} ${e(r.naam || [r.ophaal_adres, r.aflever_adres].filter(Boolean).join(' → '))}</a>${r.soort === 'registratie' ? ` <span class="muted small">${r.prijs_type === 'regie' ? 'regie' : 'vast'}</span>` : ''}</td>
          <td>${e(r.klant_naam || '—')}${!r.klant_id ? ' <span class="badge b-bad">geen klant</span>' : ''}</td>
          <td class="num" data-waarde="${Number(r.bedrag) || 0}">${r.bedrag ? euro(r.bedrag) : '<span class="badge b-warn">geen prijs</span>'}</td></tr>`
          )
          .join('')}</tbody></table></div>`
      : '<div class="empty small">Geen ritten.</div>';
  const urenTabel = (lijst, naam) =>
    lijst.length
      ? `<div class="tablewrap"><table class="table sorteerbaar"><thead><tr>${magSchrijven ? '<th class="chk"><input type="checkbox" data-alles></th>' : ''}<th data-sorteer="tekst" aria-sort="ascending">Datum</th><th data-sorteer="tekst">Chauffeur</th><th data-sorteer="tekst">Klant</th><th data-sorteer="tekst">Omschrijving</th><th data-sorteer="tekst">Tarief</th><th class="num" data-sorteer="getal">Uren / km</th><th class="num" data-sorteer="getal">Bedrag</th></tr></thead><tbody>${lijst
          .map(
            (o) => `<tr>${magSchrijven ? `<td class="chk"><input type="checkbox" name="${naam}" value="${e(o.id)}"></td>` : ''}<td data-waarde="${e(o.datum || '')}">${datumNl(o.datum)}</td>
          <td>${e(o.chauffeur_naam || '')}</td><td>${e(o.klant_naam || '—')}${!o.klant_id ? ' <span class="badge b-bad">geen klant</span>' : ''}</td>
          <td>${e(o.omschrijving || '—')}</td>
          <td>${o.tariefNaam ? e(o.tariefNaam) : '<span class="badge b-warn" title="Leg bij Relaties → Tarieven een uurtarief voor deze klant vast">geen tarief</span>'}</td>
          <td class="num" data-waarde="${Number(o.uren) || 0}">${String(r2(o.uren)).replace('.', ',')} u / ${Math.round(o.km || 0)} km</td>
          <td class="num" data-waarde="${Number(o.bedrag) || 0}">${o.zonderPrijs ? '<span class="badge b-warn">prijs ontbreekt</span> ' : ''}${euro(o.bedrag)}</td></tr>`
          )
          .join('')}</tbody></table></div>`
      : '<div class="empty small">Geen uren.</div>';

  const openRitten = ritten('open');
  const openUren = opdrachten('open');
  const vrijRitten = ritten('vrijgegeven');
  const vrijUren = opdrachten('vrijgegeven');
  const filterForm = `<form method="get" action="/facturatie/vrijgeven" class="card form filterbalk vrij">
    <div class="fgrid">
      <label class="f">Van<input type="date" name="van" value="${e(van)}"></label>
      <label class="f">Tot en met<input type="date" name="tot" value="${e(tot)}"></label>
      <label class="f">Klant<select name="klant"><option value="">Alle klanten</option>${klanten.map((k) => `<option value="${e(k.id)}" ${k.id === klantId ? 'selected' : ''}>${e(k.naam)}</option>`).join('')}</select></label>
      <div style="display:flex;align-items:flex-end"><button class="btn">Toon</button></div>
    </div></form>`;
  const terug = `<input type="hidden" name="terug" value="${e(url.pathname + url.search)}">`;
  return `<div class="pagehead"><div><h1>Vrijgeven voor facturatie</h1><p>Afgeronde ritten en uren die de administratie mag factureren. Uren op een klant (zonder rit) staan onder "Uren". Na vrijgeven staan ze bij Facturen → Klaar om te factureren, op één verzamelfactuur per klant.</p></div></div>
${kan(gebruiker, 'facturatie', LEZEN) ? tabs('vrijgeven', gebruiker) : ''}
${flash(url)}
${filterForm}
<form method="post" action="/facturatie/vrijgeven" class="form vrij">
  ${terug}<input type="hidden" name="actie" value="vrijgeven">
  <section class="card flush"><div class="card-head" style="padding:16px 18px 0"><h2>Nog vrij te geven</h2>${magSchrijven && (openRitten.length || openUren.length) ? `<div class="actions"><button class="btn sm" name="markeer" value="gefactureerd" data-confirm="De geselecteerde regels op gefactureerd zetten? Ze zijn dan buiten de app om gefactureerd en komen niet meer op een factuur.">${icoon('check')}Al gefactureerd</button><button class="btn primary sm">${icoon('check')}Geselecteerde vrijgeven</button></div>` : ''}</div>
    <h3 class="sectiekop-klein">Ritten (${openRitten.length})</h3>${ritTabel(openRitten, 'rit')}
    <h3 class="sectiekop-klein">Uren (${openUren.length})</h3>${urenTabel(openUren, 'opdracht')}
  </section>
</form>
<form method="post" action="/facturatie/vrijgeven" class="form vrij">
  ${terug}<input type="hidden" name="actie" value="terugzetten">
  <section class="card flush"><div class="card-head" style="padding:16px 18px 0"><h2>Vrijgegeven, nog niet gefactureerd</h2>${magSchrijven && (vrijRitten.length || vrijUren.length) ? `<div class="actions"><button class="btn sm" name="markeer" value="gefactureerd" data-confirm="De geselecteerde regels op gefactureerd zetten? Ze zijn dan buiten de app om gefactureerd en komen niet meer op een factuur.">${icoon('check')}Al gefactureerd</button><button class="btn sm">Geselecteerde terugzetten</button></div>` : ''}</div>
    <h3 class="sectiekop-klein">Ritten (${vrijRitten.length})</h3>${ritTabel(vrijRitten, 'rit')}
    <h3 class="sectiekop-klein">Uren (${vrijUren.length})</h3>${urenTabel(vrijUren, 'opdracht')}
  </section>
</form>`;
}

// ---- Grootboek ----

// ---------------------------------------------------------------- Grootboek uit Reeleezee (V100)
// Reeleezee is leidend voor het rekeningschema: rekeningen worden op nummer
// gekoppeld, namen overgenomen, nieuwe toegevoegd en in Reeleezee
// gearchiveerde rekeningen hier op niet-actief gezet. Er wordt niets verwijderd.
export async function rlzGrootboekSync(gebruiker = null) {
  if (!rlz.rlzIngesteld()) return { ok: false, fout: 'De Reeleezee-koppeling is niet ingesteld.' };
  const r = await rlz.rlzGrootboekOphalen();
  if (!r.ok) {
    zetAppInstelling('rlz_gb_laatste', JSON.stringify({ op: new Date().toISOString(), fout: r.tekst }));
    return { ok: false, fout: r.tekst };
  }
  const uit = { op: new Date().toISOString(), totaal: 0, nieuw: [], hernoemd: [], gekoppeld: 0, uitgezet: [], alleenApp: [] };
  const gezien = new Set();
  for (const x of r.rekeningen) {
    const g = db.prepare('SELECT * FROM grootboekrekeningen WHERE rlz_id = ?').get(x.id) || db.prepare('SELECT * FROM grootboekrekeningen WHERE nummer = ?').get(x.nummer);
    if (x.gearchiveerd) {
      if (g && g.actief) {
        db.prepare('UPDATE grootboekrekeningen SET actief = 0, rlz_id = ? WHERE id = ?').run(x.id, g.id);
        uit.uitgezet.push(`${g.nummer} ${g.naam}`);
      }
      if (g) gezien.add(g.id);
      continue;
    }
    uit.totaal++;
    if (!g) {
      const res = db
        .prepare("INSERT INTO grootboekrekeningen (nummer, naam, soort, btw_code, toelichting, rlz_id) VALUES (?, ?, ?, 'hoog', 'Uit Reeleezee', ?)")
        .run(x.nummer.slice(0, 20), (x.naam || x.nummer).slice(0, 120), x.soort, x.id);
      gezien.add(Number(res.lastInsertRowid));
      uit.nieuw.push(`${x.nummer} ${x.naam}`);
      continue;
    }
    gezien.add(g.id);
    if (g.rlz_id !== x.id) uit.gekoppeld++;
    if (x.naam && g.naam !== x.naam) uit.hernoemd.push(`${g.nummer}: ${g.naam} → ${x.naam}`);
    if (g.nummer !== x.nummer && !db.prepare('SELECT 1 FROM grootboekrekeningen WHERE nummer = ? AND id != ?').get(x.nummer, g.id)) {
      uit.hernoemd.push(`nummer ${g.nummer} → ${x.nummer}`);
      db.prepare('UPDATE grootboekrekeningen SET nummer = ? WHERE id = ?').run(x.nummer.slice(0, 20), g.id);
    }
    db.prepare('UPDATE grootboekrekeningen SET naam = ?, rlz_id = ?, actief = 1 WHERE id = ?').run((x.naam || g.naam).slice(0, 120), x.id, g.id);
  }
  // Rekeningen die alleen in de app staan, gaan weg: grootboeknummers komen uit Reeleezee.
  // (Alleen als Reeleezee echt een rekeningschema gaf, anders zou alles verdwijnen.)
  uit.verwijderd = [];
  if (uit.totaal > 0) {
    const kaartWeg = rlzKaart('rlz_rekeningen');
    for (const g of db.prepare('SELECT * FROM grootboekrekeningen').all()) {
      if (gezien.has(g.id)) continue;
      db.prepare('UPDATE factuurregels SET grootboek_id = NULL WHERE grootboek_id = ?').run(g.id);
      db.prepare('DELETE FROM grootboekrekeningen WHERE id = ?').run(g.id);
      delete kaartWeg[g.id];
      uit.verwijderd.push(`${g.nummer} ${g.naam}`);
    }
    zetAppInstelling('rlz_rekeningen', JSON.stringify(kaartWeg));
  }
  // Omzetrekeningen meteen gebruiken voor de factuurregels naar Reeleezee.
  const kaart = rlzKaart('rlz_rekeningen');
  for (const g of db.prepare("SELECT id, rlz_id, actief FROM grootboekrekeningen WHERE soort = 'omzet' AND rlz_id IS NOT NULL").all()) {
    if (g.actief) kaart[g.id] = g.rlz_id;
    else delete kaart[g.id];
  }
  zetAppInstelling('rlz_rekeningen', JSON.stringify(kaart));
  zetAppInstelling('rlz_gb_laatste', JSON.stringify(uit));
  if (gebruiker) logActie(gebruiker, 'Grootboek gesynchroniseerd met Reeleezee', 'grootboek', null, `${uit.nieuw.length} nieuw, ${uit.hernoemd.length} gewijzigd, ${uit.uitgezet.length} uitgezet`);
  return { ok: true, ...uit };
}
function grootboekSyncHtml(magBeheer) {
  if (!rlz.rlzIngesteld()) return '';
  let l = null;
  try {
    l = JSON.parse(appInstelling('rlz_gb_laatste') || 'null');
  } catch {
    l = null;
  }
  const lijst = (titel, items) => (items && items.length ? `<details class="uitklap licht"><summary>${titel} (${items.length})</summary><ul class="synclijst" style="padding:0 18px 10px 36px">${items.slice(0, 300).map((x) => `<li>${e(x)}</li>`).join('')}</ul></details>` : '');
  return `<section class="card"><div class="card-head"><h2>Sync met Reeleezee</h2>${magBeheer ? '<form method="post" action="/facturatie/grootboek/rlzsync" class="inline-form"><button class="btn">Sync met Reeleezee</button></form>' : ''}</div>
<p class="hint">De grootboeknummers komen uit Reeleezee: rekeningen worden op nummer gekoppeld, namen overgenomen, nieuwe toegevoegd, in Reeleezee gearchiveerde rekeningen hier niet-actief gezet en rekeningen die alleen in de app staan verwijderd. Gebeurt ook elk half uur.</p>
${l ? (l.fout ? `<div class="flash fout">Laatste sync ${datumNl(l.op)}: ${e(l.fout)}</div>` : `<p>Laatste sync ${new Date(l.op).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}: <b>${l.totaal}</b> rekeningen in Reeleezee · ${l.nieuw.length} nieuw · ${l.hernoemd.length} gewijzigd · ${l.uitgezet.length} niet meer actief · ${(l.verwijderd || []).length} verwijderd (alleen in de app)</p>
${lijst('Nieuw toegevoegd', l.nieuw)}${lijst('Gewijzigd', l.hernoemd)}${lijst('Niet meer actief (gearchiveerd in Reeleezee)', l.uitgezet)}${lijst('Verwijderd (stond alleen in de app)', l.verwijderd || [])}`) : '<p class="muted">Nog niet gesynchroniseerd.</p>'}
</section>`;
}

function pagGrootboek(gebruiker, url) {
  const lijst = db.prepare('SELECT g.*, (SELECT COUNT(*) FROM factuurregels r WHERE r.grootboek_id = g.id) AS gebruikt FROM grootboekrekeningen g ORDER BY nummer').all();
  const magBeheer = kan(gebruiker, 'facturatie', BEHEER);
  const uitRlz = rlz.rlzIngesteld();
  const soortOpties = (s) => ['omzet', 'kosten', 'balans'].map((x) => `<option value="${x}" ${x === s ? 'selected' : ''}>${x[0].toUpperCase() + x.slice(1)}</option>`).join('');
  const btwOpt = (c) => Object.entries(BTW).map(([k, v]) => `<option value="${k}" ${k === c ? 'selected' : ''}>${v.label}</option>`).join('');
  return `<div class="pagehead"><div><h1>Grootboek</h1><p>${uitRlz ? 'Rekeningen komen uit Reeleezee. Nummer en naam pas je aan in Reeleezee; hier stel je per rekening de soort, het standaard btw-tarief en een toelichting in.' : 'Rekeningen voor omzet en kosten. Houd de nummers gelijk aan het rekeningschema in Reeleezee.'}</p></div></div>
${tabs('grootboek', gebruiker)}
${flash(url)}
${grootboekSyncHtml(magBeheer)}
${
  magBeheer
    ? `<form method="post" action="/facturatie/grootboek" class="form vrij"><div class="card flush tablewrap"><table class="table">
  <thead><tr><th>Nummer</th><th>Naam</th><th>Soort</th><th>Btw</th><th>Toelichting</th><th>Actief</th></tr></thead><tbody>
  ${lijst
    .map(
      (g) => `<tr${g.actief ? '' : ' class="muted"'}><td><input type="hidden" name="gb_id" value="${g.id}"><input type="text" name="gb_nummer" value="${e(g.nummer)}" class="smal" required maxlength="20"${uitRlz ? ' readonly' : ''}></td>
    <td><input type="text" name="gb_naam" value="${e(g.naam)}" required maxlength="100"${uitRlz ? ' readonly' : ''}></td><td><select name="gb_soort">${soortOpties(g.soort)}</select></td>
    <td><select name="gb_btw">${btwOpt(g.btw_code)}</select></td><td><input type="text" name="gb_toelichting" value="${e(g.toelichting || '')}" maxlength="200"></td>
    <td>${uitRlz ? `<input type="hidden" name="gb_actief" value="${g.actief ? 1 : 0}">${g.actief ? 'Ja' : 'Nee (gearchiveerd in Reeleezee)'}` : `<select name="gb_actief"><option value="1" ${g.actief ? 'selected' : ''}>Ja</option><option value="0" ${!g.actief ? 'selected' : ''}>Nee</option></select>`}</td></tr>`
    )
    .join('')}
  ${uitRlz ? '' : `<tr class="nieuw"><td><input type="hidden" name="gb_id" value=""><input type="text" name="gb_nummer" placeholder="Nieuw nr." class="smal" maxlength="20"></td><td><input type="text" name="gb_naam" placeholder="Naam nieuwe rekening" maxlength="100"></td>
    <td><select name="gb_soort">${soortOpties('kosten')}</select></td><td><select name="gb_btw">${btwOpt('hoog')}</select></td><td><input type="text" name="gb_toelichting" maxlength="200"></td><td><select name="gb_actief"><option value="1">Ja</option></select></td></tr>`}
  </tbody></table></div><div class="actions"><button class="btn primary">Grootboek opslaan</button>${uitRlz ? '<span class="hint">Nieuwe rekeningen maak je in Reeleezee; ze komen bij de volgende sync vanzelf hier.</span>' : '<span class="hint">Een rekening die al gebruikt is kun je op "niet actief" zetten in plaats van verwijderen.</span>'}</div></form>`
    : `<div class="card flush tablewrap"><table class="table"><thead><tr><th>Nummer</th><th>Naam</th><th>Soort</th><th>Btw</th><th>Toelichting</th></tr></thead><tbody>${lijst
        .map((g) => `<tr${g.actief ? '' : ' class="muted"'}><td><b>${e(g.nummer)}</b></td><td>${e(g.naam)}</td><td>${e(g.soort)}</td><td>${e((BTW[g.btw_code] || BTW.hoog).label)}</td><td>${e(g.toelichting || '')}</td></tr>`)
        .join('')}</tbody></table></div>`
}`;
}

// ---- Instellingen ----
function pagInstellingen(gebruiker, url) {
  const ids = new Set(String(inst('goedkeurders') || '').split(',').filter(Boolean));
  const kandidaten = db
    .prepare('SELECT * FROM gebruikers WHERE actief = 1 AND verwijderd = 0 ORDER BY naam')
    .all()
    .filter((u) => u.is_beheerder || (laadRechten(u).facturatie || 0) >= BEWERKEN);
  const jaar = huidigeDatum().slice(0, 4);
  const veld = (k, label, type = 'text', extra = '') =>
    `<label class="f">${label}<input type="${type}" name="${k}" value="${e(appInstelling(`fact_${k}`) || '')}" ${extra}></label>`;
  return `<div class="pagehead"><div><h1>Instellingen facturatie</h1><p>Deze gegevens staan op elke factuur en in het UBL-bestand.</p></div></div>
${tabs('instellingen', gebruiker)}
${flash(url)}
<form method="post" action="/facturatie/instellingen" class="form" style="max-width:900px">
  <section class="card form"><h2>Bedrijfsgegevens</h2><div class="fgrid">
    <label class="f">Bedrijfsnaam<input type="text" name="bedrijf_naam" value="${e(inst('bedrijf_naam'))}" maxlength="120"></label>
    ${veld('bedrijf_adres', 'Adres (straat en huisnummer)')}
    ${veld('bedrijf_postcode', 'Postcode')}
    ${veld('bedrijf_plaats', 'Plaats')}
    ${veld('bedrijf_telefoon', 'Telefoon')}
    ${veld('bedrijf_email', 'E-mailadres op de factuur', 'email')}
    ${veld('bedrijf_website', 'Website')}
    ${veld('bedrijf_kvk', 'KvK-nummer')}
    ${veld('bedrijf_btw', 'Btw-nummer', 'text', 'placeholder="NL000000000B01"')}
    ${veld('bedrijf_iban', 'IBAN')}
    ${veld('bedrijf_bic', 'BIC')}
    <label class="f">Standaard betaaltermijn (dagen)<input type="number" min="0" max="365" name="betaaltermijn" value="${e(inst('betaaltermijn'))}"></label>
    ${veld('bedrijf_slogan', 'Slogan rechts in de voettekst (optioneel)', 'text', 'maxlength="60"')}
    <label class="f full">Voorwaarden onderaan de factuur (optioneel)<textarea name="bedrijf_voorwaarden" rows="2" maxlength="600" placeholder="Bijv. op al onze diensten zijn de ... voorwaarden van toepassing.">${e(appInstelling('fact_bedrijf_voorwaarden') || '')}</textarea></label>
  </div></section>
  <section class="card form"><h2>Versturen</h2><div class="fgrid">
    <label class="f">Afzender (postvak in Microsoft 365)<input type="email" name="afzender" value="${e(inst('afzender'))}" required></label>
    ${veld('vaste_cc', 'Altijd in CC (meerdere: met komma)')}
    <label class="f full">Verkoopfactuur-inbox van Reeleezee<input type="text" name="reeleezee_inbox" value="${e(appInstelling('fact_reeleezee_inbox') || '')}" placeholder="het e-mailadres van de verkoopinbox in Reeleezee"><span class="hint">Elke verstuurde factuur gaat hier apart naartoe (PDF + UBL), zodat de boekhouder hem in Reeleezee kan boeken. Leeg = niet doorsturen.</span></label>
    <label class="f full">Onderwerp factuurmail<input type="text" name="mail_onderwerp" value="${e(inst('mail_onderwerp'))}" maxlength="200"></label>
    <label class="f full">Tekst factuurmail<textarea name="mail_tekst" rows="7" maxlength="3000">${e(inst('mail_tekst'))}</textarea><span class="hint">Je kunt gebruiken: {nummer} {bedrijf} {klant} {bedrag} {vervaldatum}. Onder de tekst komt automatisch "Administratie | ${e(inst('bedrijf_naam'))}" met het logo. Dit is de Nederlandse tekst; voor klanten met Duits, Engels of Frans gaat automatisch een vertaalde mail mee.</span></label>
    <label class="f full">Onderwerp creditfactuur<input type="text" name="credit_onderwerp" value="${e(inst('credit_onderwerp'))}" maxlength="200"></label>
    <label class="f full">Tekst creditfactuur<textarea name="credit_tekst" rows="4" maxlength="3000">${e(inst('credit_tekst'))}</textarea></label>
  </div>${mailIngesteld() ? '' : '<div class="flash info">Mail is nog niet ingesteld op de server: facturen komen dan in het containerlog in plaats van bij de klant.</div>'}</section>
  <section class="card form"><h2>Goedkeuring</h2>
    <p class="hint">Vink aan wie een factuur moet goedkeuren voordat hij verstuurd wordt. Niemand aangevinkt = direct versturen door wie mag factureren.</p>
    <div class="rolepick">${kandidaten
      .map((u) => `<label class="rolechip"><input type="checkbox" name="goedkeurders" value="${e(u.id)}" ${ids.has(u.id) ? 'checked' : ''}><span><i></i>${e(u.naam)}</span></label>`)
      .join('') || '<span class="muted">Geen gebruikers met recht Bewerken op Facturatie.</span>'}</div>
  </section>
  <section class="card form"><h2>Factuurnummers</h2>
    <p class="hint">Nummers zijn jaar + volgnummer: ${jaar}0001, ${jaar}0002, … Sluit je aan op een bestaande reeks, vul dan hieronder het eerstvolgende nummer in (alleen hoger dan het laatst gebruikte).</p>
    <div class="fgrid"><label class="f">Eerstvolgend volgnummer in ${jaar}<input type="number" min="1" max="99999" name="startnummer" value="${e(appInstelling(`fact_startnummer_${jaar}`) || '')}" placeholder="bijv. 125"></label>
    <div class="small muted" style="align-self:end">Volgende factuur krijgt: <b>${e(volgendNummer(jaar))}</b></div></div>
  </section>
  <div class="actions"><button class="btn primary">Instellingen opslaan</button></div>
</form>`;
}

// ---------------------------------------------------------------- routes
/**
 * h = { leesFormulier, stuurHtml, stuurJson, redirect, layout, opdrachtFactuurInfo }
 */
export async function behandelFacturatie(req, res, url, gebruiker, h) {
  const { pathname } = url;
  const methode = req.method;
  const isKoppeling = pathname === '/beheer/koppelingen/reeleezee' || pathname.startsWith('/beheer/koppelingen/reeleezee/');
  if (pathname !== '/facturatie' && !pathname.startsWith('/facturatie/') && !isKoppeling) return false;
  const toon = (titel, inhoud, status = 200) => h.stuurHtml(res, status, h.layout({ titel, actief: isKoppeling ? 'beheer' : 'facturatie', gebruiker, inhoud }));
  const terugNaar = (pad, { ok, fout } = {}) =>
    h.redirect(res, `${pad}${pad.includes('?') ? '&' : '?'}${ok ? `ok=${encodeURIComponent(ok)}` : ''}${fout ? `fout=${encodeURIComponent(fout)}` : ''}`);
  const geenToegang = () => toon('Geen toegang', '<div class="card"><h1>Geen toegang</h1><p class="muted">Je hebt hiervoor niet genoeg rechten.</p></div>', 403);

  // ---- Vrijgeven (planning óf facturatie) ----
  if (pathname === '/facturatie/vrijgeven') {
    if (!(kan(gebruiker, 'planning', LEZEN) || kan(gebruiker, 'facturatie', LEZEN))) return geenToegang(), true;
    if (methode === 'GET') return h.stuurHtml(res, 200, h.layout({ titel: 'Vrijgeven', actief: 'vrijgeven', gebruiker, inhoud: pagVrijgeven(gebruiker, url, h) })), true;
    if (methode === 'POST') {
      if (!(kan(gebruiker, 'planning', BEWERKEN) || kan(gebruiker, 'facturatie', BEWERKEN))) return geenToegang(), true;
      const v = await h.leesFormulier(req);
      const terug = /^\/facturatie\/vrijgeven(\?|$)/.test(v.terug || '') ? v.terug : '/facturatie/vrijgeven';
      const ritIds = (v._raw ? v._raw.getAll('rit') : []).slice(0, 2000);
      const opdIds = (v._raw ? v._raw.getAll('opdracht') : []).slice(0, 2000);
      let n = 0;
      // Eenmalig: buiten de app al gefactureerd (V67). Verdwijnt uit vrijgeven en facturatie.
      if (v.markeer === 'gefactureerd') {
        const r = db.prepare("UPDATE ritten SET factuur_status = 'gefactureerd', gefactureerd = 1 WHERE id = ? AND factuur_id IS NULL AND status = 'afgerond' AND factuur_status IN ('open', 'vrijgegeven')");
        const o = db.prepare("UPDATE opdrachten SET factuur_status = 'gefactureerd', gefactureerd = 1 WHERE id = ? AND factuur_id IS NULL AND status = 'afgerond' AND rit_id IS NULL AND factuur_status IN ('open', 'vrijgegeven')");
        for (const id of ritIds) n += r.run(id).changes;
        for (const id of opdIds) n += o.run(id).changes;
        logActie(gebruiker, 'Gemarkeerd als al gefactureerd (buiten de app)', 'facturatie', null, `${n} item(s): ${[...ritIds, ...opdIds].join(', ').slice(0, 500)}`);
        return terugNaar(terug, { ok: `${n} item(s) op gefactureerd gezet (buiten de app).` }), true;
      }
      if (v.actie === 'vrijgeven') {
        const r = db.prepare("UPDATE ritten SET factuur_status = 'vrijgegeven', vrijgegeven_op = datetime('now') WHERE id = ? AND factuur_status = 'open' AND status = 'afgerond'");
        const o = db.prepare("UPDATE opdrachten SET factuur_status = 'vrijgegeven', vrijgegeven_op = datetime('now') WHERE id = ? AND factuur_status = 'open' AND status = 'afgerond' AND rit_id IS NULL");
        for (const id of ritIds) n += r.run(id).changes;
        for (const id of opdIds) n += o.run(id).changes;
        logActie(gebruiker, 'Vrijgegeven voor facturatie', 'facturatie', null, `${n} item(s)`);
        return terugNaar(terug, { ok: `${n} item(s) vrijgegeven voor facturatie.` }), true;
      }
      if (v.actie === 'terugzetten') {
        const r = db.prepare("UPDATE ritten SET factuur_status = 'open', vrijgegeven_op = NULL WHERE id = ? AND factuur_status = 'vrijgegeven'");
        const o = db.prepare("UPDATE opdrachten SET factuur_status = 'open', vrijgegeven_op = NULL WHERE id = ? AND factuur_status = 'vrijgegeven'");
        for (const id of ritIds) n += r.run(id).changes;
        for (const id of opdIds) n += o.run(id).changes;
        logActie(gebruiker, 'Teruggezet van facturatie', 'facturatie', null, `${n} item(s)`);
        return terugNaar(terug, { ok: `${n} item(s) teruggezet.` }), true;
      }
      return h.redirect(res, terug), true;
    }
  }

  // Alles hieronder valt onder de module facturatie (centrale controle in server.js).
  if (pathname === '/facturatie' && methode === 'GET') return toon('Facturatie', pagOverzicht(gebruiker, url, h)), true;

  if (pathname === '/facturatie/maken' && methode === 'POST') {
    const v = await h.leesFormulier(req);
    try {
      const ids = factuurVanVrijgegeven(String(v.klant_id || ''), gebruiker, h);
      if (ids.length === 1) return h.redirect(res, `/facturatie/${ids[0]}`), true;
      return terugNaar('/facturatie?tab=concept', { ok: `${ids.length} conceptfacturen gemaakt (één per rit).` }), true;
    } catch (fout) {
      return terugNaar('/facturatie?tab=klaar', { fout: fout.message }), true;
    }
  }
  // Al buiten de app om gefactureerd (V33): rit, zending, losse dag of de
  // hele verzamelfactuur van een klant van de lijst halen zonder factuur te maken.
  if (pathname === '/facturatie/buiten-app' && methode === 'GET') {
    const k = buitenAppInfo(url.searchParams.get('bron'), url.searchParams.get('id') || '');
    if (!k) return terugNaar('/facturatie?tab=klaar', { fout: 'Dit staat niet (meer) klaar om te factureren.' }), true;
    return toon('Al gefactureerd', pagBuitenApp(k, url)), true;
  }
  if (pathname === '/facturatie/buiten-app' && methode === 'POST') {
    const v = await h.leesFormulier(req);
    const id = String(v.id || '');
    // V116: koppelen aan een bestaande (definitieve) factuur, of zonder factuur.
    let koppel = null;
    if (v.factuur_id) {
      koppel = db.prepare("SELECT id, nummer FROM facturen WHERE id = ? AND nummer IS NOT NULL").get(String(v.factuur_id));
      if (!koppel) return terugNaar('/facturatie?tab=klaar', { fout: 'Die factuur bestaat niet of is nog niet definitief.' }), true;
    }
    const fid = koppel ? koppel.id : null;
    let n = 0;
    let wat = '';
    if (v.bron === 'rit') {
      const r = db.prepare("SELECT ritnummer FROM ritten WHERE id = ?").get(id);
      n = db.prepare("UPDATE ritten SET factuur_status = 'gefactureerd', gefactureerd = 1, factuur_id = ? WHERE id = ? AND factuur_id IS NULL AND factuur_status = 'vrijgegeven'").run(fid, id).changes;
      wat = r ? `Rit ${r.ritnummer}` : 'Rit';
    } else if (v.bron === 'zending') {
      const zids = id.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100);
      for (const zid of zids) {
        const m = db.prepare("UPDATE rit_zendingen SET factuur_status = 'gefactureerd', factuur_id = ? WHERE id = ? AND factuur_id IS NULL AND factuur_status = 'vrijgegeven'").run(fid, zid).changes;
        if (m) synchroniseerGroupage(zid);
        n += m;
      }
      wat = zids.length > 1 ? `${zids.length} zendingen` : 'Zending';
    } else if (v.bron === 'opdracht') {
      n = db.prepare("UPDATE opdrachten SET factuur_status = 'gefactureerd', gefactureerd = 1, factuur_id = ? WHERE id = ? AND factuur_id IS NULL AND factuur_status = 'vrijgegeven' AND rit_id IS NULL").run(fid, id).changes;
      wat = 'Dag';
    } else if (v.bron === 'verzamel') {
      n =
        db.prepare("UPDATE opdrachten SET factuur_status = 'gefactureerd', gefactureerd = 1, factuur_id = ? WHERE klant_id = ? AND factuur_id IS NULL AND factuur_status = 'vrijgegeven' AND status = 'afgerond' AND rit_id IS NULL").run(fid, id).changes +
        db.prepare("UPDATE ritten SET factuur_status = 'gefactureerd', gefactureerd = 1, factuur_id = ? WHERE klant_id = ? AND factuur_id IS NULL AND factuur_status = 'vrijgegeven' AND status = 'afgerond' AND soort != 'registratie' AND COALESCE(prijs_type, '') != 'groupage'").run(fid, id).changes;
      wat = 'Verzamelfactuur';
    }
    if (!n) return terugNaar('/facturatie?tab=klaar', { fout: 'Dit staat niet (meer) klaar om te factureren.' }), true;
    if (koppel) {
      log(koppel.id, gebruiker, 'Gekoppeld als al gefactureerd', `${wat}${n > 1 ? ` (${n} onderdelen)` : ''}`);
      logActie(gebruiker, 'Al gefactureerd, gekoppeld aan factuur', v.bron === 'verzamel' ? 'klant' : v.bron, id, `${wat} → factuur ${koppel.nummer}`);
      return terugNaar('/facturatie?tab=klaar', { ok: `${wat} staat nu op gefactureerd en is gekoppeld aan factuur ${koppel.nummer}.` }), true;
    }
    logActie(gebruiker, 'Buiten de app gefactureerd', v.bron === 'verzamel' ? 'klant' : v.bron, id, `${wat}${n > 1 ? ` (${n} onderdelen)` : ''}`);
    return terugNaar('/facturatie?tab=klaar', { ok: `${wat} staat nu op gefactureerd (buiten de app om). Terugzetten kan op de ritpagina of in het weekoverzicht.` }), true;
  }
  // Verzamelfactuur: losse dagen zonder rit (en oude ritten) van één klant.
  // XML (UBL) van alle definitieve facturen in een periode, in één zip.
  if (pathname === '/facturatie/xml-export' && methode === 'GET') {
    const van = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('van') || '') ? url.searchParams.get('van') : '0000-01-01';
    const tot = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('tot') || '') ? url.searchParams.get('tot') : '9999-12-31';
    const formaat = url.searchParams.get('formaat') === 'ubl' ? 'ubl' : 'reeleezee';
    const rijen = db.prepare(`SELECT * FROM facturen WHERE nummer IS NOT NULL${formaat === 'ubl' ? ' AND ubl_bestand IS NOT NULL' : ''} AND factuurdatum BETWEEN ? AND ? ORDER BY nummer`).all(van, tot);
    const bestanden = [];
    for (const r of rijen) {
      try {
        bestanden.push(formaat === 'ubl' ? { naam: `${r.nummer}.xml`, data: actueleUbl(r) } : { naam: `Factuur_${r.nummer}.xml`, data: reeleezeeXml(r) });
      } catch {
        /* bestand ontbreekt: overslaan */
      }
    }
    if (!bestanden.length) return terugNaar('/facturatie', { fout: 'Geen definitieve facturen met XML in deze periode.' }), true;
    logActie(gebruiker, 'XML-export facturen', 'facturatie', null, `${bestanden.length} factu(u)r(en), ${van} t/m ${tot}`);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="facturen-xml-${van}-tm-${tot}.zip"`,
      'Cache-Control': 'private, no-store',
    });
    res.end(maakZip(bestanden));
    return true;
  }
  if (pathname === '/facturatie/maken-verzamel' && methode === 'POST') {
    const v = await h.leesFormulier(req);
    try {
      const ids = factuurVanVrijgegeven(String(v.klant_id || ''), gebruiker, h, { alleenVerzamel: true });
      return h.redirect(res, `/facturatie/${ids[0]}`), true;
    } catch (fout) {
      return terugNaar('/facturatie?tab=klaar', { fout: fout.message }), true;
    }
  }
  // Factuur van één rit (knop op de ritpagina of in Klaar om te factureren).
  if (pathname === '/facturatie/maken-rit' && methode === 'POST') {
    const v = await h.leesFormulier(req);
    const rit = db.prepare("SELECT id, klant_id, prijs_type FROM ritten WHERE id = ? AND soort = 'registratie'").get(String(v.rit_id || ''));
    if (!rit || (!rit.klant_id && rit.prijs_type !== 'groupage')) return terugNaar('/facturatie?tab=klaar', { fout: 'Rit niet gevonden of zonder klant.' }), true;
    try {
      let ids = [];
      if (rit.prijs_type === 'groupage') {
        let klanten = db.prepare("SELECT DISTINCT klant_id FROM rit_zendingen WHERE rit_id = ? AND factuur_status = 'vrijgegeven' AND factuur_id IS NULL AND klant_id IS NOT NULL").all(rit.id);
        // Vanuit Klaar om te factureren: alleen deze ene zending.
        const zendingId = v.zending_id ? String(v.zending_id) : null;
        if (zendingId || v.alleen_klant === '1') klanten = klanten.filter((k) => k.klant_id === String(v.klant_id || ''));
        if (!klanten.length) throw new Error('Er staan geen zendingen van deze rit klaar voor facturatie.');
        for (const k of klanten) ids.push(...factuurVanVrijgegeven(k.klant_id, gebruiker, h, { alleenRitId: rit.id, alleenZendingId: zendingId }));
      } else ids = factuurVanVrijgegeven(rit.klant_id, gebruiker, h, { alleenRitId: rit.id });
      if (v.terug === 'klaar' && ids.length > 1) return terugNaar('/facturatie?tab=concept', { ok: `${ids.length} conceptfacturen gemaakt.` }), true;
      if (ids.length > 1) return terugNaar('/facturatie?tab=concept', { ok: `${ids.length} conceptfacturen gemaakt (één per klant).` }), true;
      return h.redirect(res, `/facturatie/${ids[0]}`), true;
    } catch (fout) {
      if (v.terug === 'klaar') return terugNaar('/facturatie?tab=klaar', { fout: fout.message }), true;
      return h.redirect(res, `/rit/${rit.id}?fout=${encodeURIComponent(fout.message)}`), true;
    }
  }
  if (pathname === '/facturatie/rlzsync' && methode === 'POST') {
    if (!kan(gebruiker, 'facturatie', BEWERKEN)) return geenToegang(), true;
    if (!rlz.rlzIngesteld()) return terugNaar('/facturatie', { fout: 'De Reeleezee-koppeling is niet ingesteld.' }), true;
    if (rlzImportBezig()) return terugNaar('/facturatie', { ok: 'De sync met Reeleezee loopt al.' }), true;
    logActie(gebruiker, 'Facturen gesynchroniseerd met Reeleezee', 'facturatie');
    (async () => {
      await rlzFacturenOphalen();
      await rlzBetaalstatus(gebruiker);
    })().catch((fout) => console.error('[Reeleezee-facturen]', fout));
    return terugNaar('/facturatie', { ok: 'Sync met Reeleezee gestart. Dit kan even duren; ververs de pagina om de voortgang te zien.' }), true;
  }
  if (pathname === '/facturatie/betaalstatus' && methode === 'POST') {
    if (!kan(gebruiker, 'facturatie', BEWERKEN)) return geenToegang(), true;
    const r = await rlzBetaalstatus(gebruiker);
    return terugNaar('/facturatie', r.ok ? { ok: `Status bijgewerkt uit Reeleezee (${r.bekeken} factu${r.bekeken === 1 ? 'ur' : 'ren'}): ${r.aantal} nieuw betaald${r.verwijderd ? `, ${r.verwijderd} niet meer in Reeleezee (kunnen opnieuw worden verstuurd)` : ''}.` } : { fout: r.fout }), true;
  }
  if (pathname === '/facturatie/los' && methode === 'POST') {
    const v = await h.leesFormulier(req);
    const klant = db.prepare('SELECT id FROM klanten WHERE id = ?').get(String(v.klant_id || ''));
    if (!klant) return terugNaar('/facturatie', { fout: 'Kies een klant.' }), true;
    const id = maakConcept({ klantId: klant.id, gebruiker });
    log(id, gebruiker, 'Losse conceptfactuur gemaakt');
    return h.redirect(res, `/facturatie/${id}`), true;
  }

  if (pathname === '/facturatie/grootboek/rlzsync' && methode === 'POST') {
    if (!kan(gebruiker, 'facturatie', BEHEER)) return geenToegang(), true;
    const r = await rlzGrootboekSync(gebruiker);
    return terugNaar('/facturatie/grootboek', r.ok ? { ok: `Grootboek gesynchroniseerd: ${r.totaal} rekeningen uit Reeleezee, ${r.nieuw.length} nieuw, ${r.hernoemd.length} gewijzigd, ${r.verwijderd.length} verwijderd.` } : { fout: r.fout }), true;
  }
  if (pathname === '/facturatie/grootboek') {
    if (methode === 'GET') return toon('Grootboek', pagGrootboek(gebruiker, url)), true;
    if (methode === 'POST') {
      if (!kan(gebruiker, 'facturatie', BEHEER)) return geenToegang(), true;
      const v = await h.leesFormulier(req);
      const a = (k) => (v._raw ? v._raw.getAll(k) : []);
      const ids = a('gb_id');
      const nummers = a('gb_nummer');
      const namen = a('gb_naam');
      const soorten = a('gb_soort');
      const btws = a('gb_btw');
      const toel = a('gb_toelichting');
      const actief = a('gb_actief');
      const gezien = new Set();
      try {
        db.exec('BEGIN');
        for (let i = 0; i < ids.length; i++) {
          const nummer = String(nummers[i] || '').trim().slice(0, 20);
          const naam = String(namen[i] || '').trim().slice(0, 100);
          if (!nummer && !naam) continue;
          if (!nummer || !naam) throw new Error('Elke rekening heeft een nummer en een naam nodig.');
          if (gezien.has(nummer)) throw new Error(`Rekeningnummer ${nummer} staat er dubbel in.`);
          gezien.add(nummer);
          const soort = ['omzet', 'kosten', 'balans'].includes(soorten[i]) ? soorten[i] : 'kosten';
          const btw = BTW[btws[i]] ? btws[i] : 'hoog';
          if (rlz.rlzIngesteld()) {
            // Nummer, naam en actief komen uit Reeleezee: alleen soort, btw en toelichting opslaan.
            if (ids[i]) db.prepare('UPDATE grootboekrekeningen SET soort = ?, btw_code = ?, toelichting = ? WHERE id = ?').run(soort, btw, String(toel[i] || '').slice(0, 200), Number(ids[i]));
            continue;
          }
          if (ids[i]) {
            db.prepare('UPDATE grootboekrekeningen SET nummer = ?, naam = ?, soort = ?, btw_code = ?, toelichting = ?, actief = ? WHERE id = ?').run(
              nummer, naam, soort, btw, String(toel[i] || '').slice(0, 200), actief[i] === '0' ? 0 : 1, Number(ids[i])
            );
          } else {
            db.prepare('INSERT INTO grootboekrekeningen (nummer, naam, soort, btw_code, toelichting) VALUES (?, ?, ?, ?, ?)').run(nummer, naam, soort, btw, String(toel[i] || '').slice(0, 200));
          }
        }
        db.exec('COMMIT');
      } catch (fout) {
        db.exec('ROLLBACK');
        return terugNaar('/facturatie/grootboek', { fout: /UNIQUE/.test(fout.message) ? 'Een rekeningnummer bestaat al.' : fout.message }), true;
      }
      logActie(gebruiker, 'Grootboek gewijzigd', 'grootboek');
      return terugNaar('/facturatie/grootboek', { ok: 'Grootboek opgeslagen.' }), true;
    }
  }

  if (pathname === '/beheer/koppelingen/reeleezee/relaties') {
    if (!kan(gebruiker, 'beheer')) return geenToegang(), true;
    if (!rlz.rlzIngesteld()) return terugNaar('/beheer/koppelingen/reeleezee', { fout: 'Stel eerst de koppeling in.' }), true;
    if (methode === 'GET') {
      if (!(rlz.rlzCache().klanten || []).length) {
        const r = await rlz.rlzKlantenOphalen();
        if (!r.ok) return terugNaar('/beheer/koppelingen/reeleezee', { fout: r.tekst }), true;
      }
      return toon('Relaties koppelen', pagRlzRelaties(gebruiker, url)), true;
    }
    if (methode === 'POST') {
      const v = await h.leesFormulier(req);
      const hier = `/beheer/koppelingen/reeleezee/relaties${v.toon === 'alle' ? '?toon=alle' : ''}`;
      if (v.stap === 'ophalen') {
        const r = await rlz.rlzKlantenOphalen();
        return terugNaar(hier, r.ok ? { ok: `${r.klanten.length} relaties opgehaald.` } : { fout: r.tekst }), true;
      }
      if (v.stap === 'koppel') {
        const ids = v._raw.getAll('klant');
        const keuzes = v._raw.getAll('rlz');
        const bestaand = new Set((rlz.rlzCache().klanten || []).map((c) => c.id));
        let gekoppeld = 0;
        let aangemaakt = 0;
        const fouten = [];
        for (let i = 0; i < ids.length; i++) {
          const klant = db.prepare('SELECT * FROM klanten WHERE id = ?').get(ids[i]);
          if (!klant) continue;
          const keuze = keuzes[i] || '';
          if (keuze === 'nieuw') {
            if (fouten.length >= 2) break; // niet doorgaan na fouten (Reeleezee blokkeert anders de login)
            const r = await rlz.rlzKlantAanmaken(klant, straatEnNummer(klant.adres));
            if (r.fout) fouten.push(`${klant.naam}: ${r.fout}`);
            else {
              db.prepare('UPDATE klanten SET rlz_id = ? WHERE id = ?').run(r.id, klant.id);
              aangemaakt++;
            }
          } else if (keuze && bestaand.has(keuze)) {
            if (klant.rlz_id !== keuze) gekoppeld++;
            db.prepare('UPDATE klanten SET rlz_id = ? WHERE id = ?').run(keuze, klant.id);
          } else if (!keuze && klant.rlz_id) {
            db.prepare('UPDATE klanten SET rlz_id = NULL WHERE id = ?').run(klant.id);
          }
        }
        logActie(gebruiker, 'Reeleezee-relaties gekoppeld', 'facturatie', null, `${gekoppeld} gekoppeld, ${aangemaakt} aangemaakt`);
        const melding = `${gekoppeld} gekoppeld, ${aangemaakt} nieuw aangemaakt in Reeleezee.`;
        return terugNaar(hier, fouten.length ? { fout: `${melding} Niet gelukt: ${fouten.join(' | ')}` } : { ok: melding }), true;
      }
      return terugNaar(hier, {}), true;
    }
  }

  if (pathname === '/facturatie/reeleezee' || pathname.startsWith('/facturatie/reeleezee/')) return h.redirect(res, pathname.replace('/facturatie/', '/beheer/koppelingen/')), true;
  // Taken met voortgang in een pop-up (V122/V123): onderzoeken, PDF-proef, PDF's bij bestaande facturen.
  const TAKEN = { '/beheer/koppelingen/reeleezee/onderzoek': 'onderzoek', '/beheer/koppelingen/reeleezee/pdfproef': 'pdfproef', '/beheer/koppelingen/reeleezee/pdfalles': 'pdfalles' };
  if (TAKEN[pathname]) {
    if (!kan(gebruiker, 'beheer')) return geenToegang(), true;
    if (methode === 'GET') return h.stuurJson(res, 200, rlzTaak), true;
    if (methode === 'POST') {
      const v = await h.leesFormulier(req);
      const soort = TAKEN[pathname];
      const nummer = String(v.nummer || '').trim().slice(0, 30);
      if (soort !== 'pdfalles' && !nummer) return h.stuurJson(res, 400, { fout: 'Vul een factuurnummer in.' }), true;
      if (!rlz.rlzIngesteld()) return h.stuurJson(res, 400, { fout: 'De Reeleezee-koppeling is niet ingesteld.' }), true;
      if (rlzTaak.bezig) return h.stuurJson(res, 409, { fout: 'Er loopt al een taak met Reeleezee. Even wachten.' }), true;
      rlzTaak = { soort, bezig: true, stappen: [], tekst: '', fout: '', nummer, klaar: null };
      const werk = soort === 'onderzoek' ? rlzOnderzoekFactuur(nummer) : soort === 'pdfproef' ? rlzPdfProef(nummer, gebruiker) : rlzPdfAlles(gebruiker);
      werk
        .then((t) => {
          rlzTaak.tekst = t;
          if (soort === 'onderzoek') zetAppInstelling('rlz_voorbeeld', t.slice(0, 60000));
        })
        .catch((x) => (rlzTaak.fout = x.message || String(x)))
        .finally(() => {
          rlzTaak.bezig = false;
          rlzTaak.klaar = new Date().toISOString();
        });
      return h.stuurJson(res, 200, { ok: true }), true;
    }
  }
  if (pathname === '/beheer/koppelingen/reeleezee') {
    if (!kan(gebruiker, 'beheer')) return geenToegang(), true;
    if (methode === 'GET') return toon('Reeleezee-koppeling', pagReeleezee(gebruiker, url)), true;
    if (methode === 'POST') {
      const v = await h.leesFormulier(req);
      const hier = '/beheer/koppelingen/reeleezee';
      if (v.stap === 'inlog') {
        const naam = String(v.rlz_gebruiker || '').trim().slice(0, 200);
        const oud = rlz.rlzInlog();
        const wachtwoord = String(v.rlz_wachtwoord || '') || (oud && oud.gebruiker === naam ? oud.wachtwoord : '');
        if (!naam || !wachtwoord) return terugNaar(hier, { fout: 'Vul gebruikersnaam en wachtwoord in.' }), true;
        const r = await rlz.rlzAdministraties({ gebruiker: naam, wachtwoord });
        if (!r.ok) return terugNaar(hier, { fout: r.tekst }), true;
        rlz.rlzZetInlog(naam, wachtwoord);
        if (r.items.length === 1) zetAppInstelling('rlz_admin_id', r.items[0].id);
        logActie(gebruiker, 'Reeleezee-koppeling ingesteld', 'facturatie');
        if (r.items.length === 1) {
          const l = await rlz.rlzLijstenVerversen();
          return terugNaar(hier, l.ok ? { ok: `Verbonden met administratie ${r.items[0].naam}. Controleer stap 3.` } : { fout: l.tekst }), true;
        }
        return terugNaar(hier, { ok: `Verbonden. ${r.items.length} administratie(s) gevonden: kies er een.` }), true;
      }
      if (!rlz.rlzInlog()) return terugNaar(hier, {}), true;
      if (v.stap === 'ontkoppel') {
        rlz.rlzOntkoppel();
        for (const k of ['rlz_btw', 'rlz_rekeningen', 'rlz_rek_standaard', 'rlz_voorbeeld']) zetAppInstelling(k, null);
        db.prepare('UPDATE klanten SET rlz_id = NULL').run();
        logActie(gebruiker, 'Reeleezee-koppeling verwijderd', 'facturatie');
        return terugNaar(hier, { ok: 'Koppeling verwijderd.' }), true;
      }
      if (v.stap === 'admin') {
        const admins = rlz.rlzCache().admins || [];
        if (!admins.some((a) => a.id === v.rlz_admin)) return terugNaar(hier, { fout: 'Kies een administratie.' }), true;
        if (v.rlz_admin !== rlz.rlzAdmin()) {
          db.prepare('UPDATE klanten SET rlz_id = NULL').run();
          for (const k of ['rlz_btw', 'rlz_rekeningen', 'rlz_rek_standaard']) zetAppInstelling(k, null);
          const c = rlz.rlzCache();
          delete c.klanten;
          zetAppInstelling('rlz_cache', JSON.stringify(c));
        }
        zetAppInstelling('rlz_admin_id', v.rlz_admin);
        const l = await rlz.rlzLijstenVerversen();
        return terugNaar(hier, l.ok ? { ok: 'Administratie gekozen. Controleer de btw-tarieven en rekeningen.' } : { fout: l.tekst }), true;
      }
      if (!rlz.rlzAdmin()) return terugNaar(hier, {}), true;
      if (v.stap === 'verversen') {
        const l = await rlz.rlzLijstenVerversen();
        return terugNaar(hier, l.ok ? { ok: 'Lijsten opgehaald.' } : { fout: l.tekst }), true;
      }
      if (v.stap === 'kaart') {
        const cache = rlz.rlzCache();
        const tar = new Set((cache.tarieven || []).map((t) => t.id));
        const rek = new Set((cache.rekeningen || []).map((r) => r.id));
        const btw = {};
        for (const c of RLZ_CODES) if (tar.has(v[`btw_${c}`])) btw[c] = v[`btw_${c}`];
        const rekeningen = {};
        for (const g of db.prepare("SELECT id FROM grootboekrekeningen WHERE soort = 'omzet'").all()) if (rek.has(v[`rek_${g.id}`])) rekeningen[g.id] = v[`rek_${g.id}`];
        zetAppInstelling('rlz_btw', JSON.stringify(btw));
        zetAppInstelling('rlz_rekeningen', JSON.stringify(rekeningen));
        zetAppInstelling('rlz_rek_standaard', rek.has(v.rek_standaard) ? v.rek_standaard : null);
        zetAppInstelling('rlz_auto', v.rlz_auto === '1' ? '1' : '0');
        zetAppInstelling('rlz_definitief', v.rlz_definitief === '1' ? '1' : '0');
        logActie(gebruiker, 'Reeleezee-instellingen gewijzigd', 'facturatie');
        return terugNaar(hier, { ok: 'Opgeslagen.' }), true;
      }
      if (v.stap === 'voorbeeld') {
        const a = encodeURIComponent(rlz.rlzAdmin());
        const lijst = await rlz.rlzVraag('GET', `/${a}/SalesInvoices?$orderby=Date%20desc&$top=15`);
        if (!lijst.ok) return terugNaar(hier, { fout: lijst.tekst }), true;
        const rijen = Array.isArray(lijst.data) ? lijst.data : (lijst.data && lijst.data.value) || [];
        const velden = ['InvoiceNumber', 'Reference', 'ReceiptNumber', 'Date', 'Status', 'DocumentType', 'Origin', 'Type', 'IsArchived', 'TotalPayableAmount'];
        const kort = (x) => Object.fromEntries(velden.filter((k) => k in x).map((k) => [k, x[k]]));
        let tekst = `// Nieuwste ${rijen.length} verkoopfacturen in Reeleezee (kort)\n${JSON.stringify(rijen.map(kort), null, 1)}`;
        // De laatst via de app verstuurde factuur: details en toegestane acties.
        const gekozenNr = String(v.nummer || '').trim();
        const laatste = (gekozenNr && db.prepare('SELECT rlz_id, nummer FROM facturen WHERE rlz_id IS NOT NULL AND nummer = ?').get(gekozenNr)) || db.prepare('SELECT rlz_id, nummer FROM facturen WHERE rlz_id IS NOT NULL ORDER BY rlz_op DESC LIMIT 1').get();
        if (laatste) {
          const d = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${encodeURIComponent(laatste.rlz_id)}`);
          tekst += `\n\n// Factuur ${laatste.nummer} (via app), status ${d.status}\n${JSON.stringify(d.data ? kort(d.data) : d.tekst, null, 1)}`;
          const act = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${encodeURIComponent(laatste.rlz_id)}/Actions`);
          tekst += `\n\n// Acties voor deze factuur (status ${act.status})\n${JSON.stringify(act.ok ? act.data : act.tekst, null, 1)}`;
        }
        // Eén zichtbare (niet via de app gemaakte) factuur volledig, ter vergelijking.
        const ander = rijen.find((x) => !laatste || x.id !== laatste.rlz_id);
        if (ander) {
          const d = await rlz.rlzVraag('GET', `/${a}/SalesInvoices/${encodeURIComponent(ander.id)}`);
          if (d.ok) tekst += `\n\n// Ter vergelijking: factuur ${ander.InvoiceNumber || ander.Reference || ander.id}\n${JSON.stringify(d.data, null, 1)}`;
        }
        // PDF en bijlagen: waar zitten ze in Reeleezee? (alleen lezen)
        if (laatste) {
          const basis = `/${a}/SalesInvoices/${encodeURIComponent(laatste.rlz_id)}`;
          const ex = await rlz.rlzVraag('GET', `${basis}?$expand=*`);
          tekst += `\n\n// Factuur met $expand=* (status ${ex.status}): velden\n${ex.ok && ex.data ? Object.keys(ex.data).join(', ') : ex.tekst}`;
          if (ex.ok && ex.data) {
            tekst += `\n// UploadList (bijlagen)\n${JSON.stringify(ex.data.UploadList ?? null, null, 1).slice(0, 4000)}`;
            const extra = Object.fromEntries(Object.entries(ex.data).filter(([k, w]) => w && typeof w === 'object' && !Array.isArray(w)).map(([k, w]) => [k, Object.keys(w).slice(0, 15)]));
            tekst += `\n// Objecten daarin: ${JSON.stringify(extra)}`;
          }
          const proef = [];
          for (const deel of ['Download', 'Uploads', 'UploadList', 'Files', 'Attachments']) {
            const r = await rlz.rlzBestand(`${basis}/${deel}`, '*/*');
            proef.push(`${deel}: ${r.status || 0}${r.type ? ` (${r.type.split(';')[0]}, ${r.buf ? r.buf.length : 0} bytes)` : ''}`);
          }
          tekst += `\n\n// Onderdelen van de factuur\n${proef.join('\n')}`;
          const adm = [];
          for (const deel of ['Uploads', 'Files', 'Documents', 'Inbox']) {
            const r = await rlz.rlzVraag('GET', `/${a}/${deel}?$top=1`);
            adm.push(`${deel}: ${r.status}${r.ok && r.data ? ` ${JSON.stringify(r.data).slice(0, 300)}` : ''}`);
          }
          tekst += `\n\n// Onderdelen van de administratie\n${adm.join('\n')}`;
          if (appInstelling('rlz_pdf_proef')) tekst += `\n\n// PDF-zoektocht bij ophalen: ${appInstelling('rlz_pdf_proef')} → ${appInstelling('rlz_pdf_pad')}`;
        }
        // E-mailadres van een relatie: waar staat het? (V108, alleen lezen)
        {
          const metMail = (rlz.rlzCache().klanten || []).find((c) => c.email && !c.gearchiveerd);
          if (metMail) {
            const cid = encodeURIComponent(metMail.id);
            const vol = await rlz.rlzVraag('GET', `/${a}/Customers/${cid}?$expand=*`);
            const relevant = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => /mail|communic|contact|channel|address/i.test(k)));
            tekst += `\n\n// E-MAIL: relatie ${metMail.naam} (${metMail.email}) met $expand=* (status ${vol.status})\n// velden: ${vol.ok && vol.data ? Object.keys(vol.data).join(', ') : vol.tekst}\n${vol.ok && vol.data ? JSON.stringify(relevant(vol.data), null, 1).slice(0, 6000) : ''}`;
            const cp = await rlz.rlzVraag('GET', `/${a}/Customers/${cid}/ContactPersons?$expand=*`);
            tekst += `\n\n// E-MAIL: contactpersonen met $expand=* (status ${cp.status})\n${cp.ok ? JSON.stringify(cp.data, null, 1).slice(0, 6000) : cp.tekst}`;
            const eerste = cp.ok ? (Array.isArray(cp.data) ? cp.data : (cp.data && cp.data.value) || [])[0] : null;
            if (eerste && eerste.id) {
              for (const pad of [`/${a}/ContactPersons/${encodeURIComponent(eerste.id)}?$expand=*`, `/${a}/Customers/${cid}/ContactPersons/${encodeURIComponent(eerste.id)}?$expand=*`]) {
                const r = await rlz.rlzVraag('GET', pad);
                tekst += `\n\n// E-MAIL: ${pad.replace(/\/[0-9a-f-]{36}/gi, '/{id}')} (status ${r.status})\n${r.ok ? JSON.stringify(relevant(r.data), null, 1).slice(0, 4000) : ''}`;
              }
            }
          } else tekst += '\n\n// E-MAIL: geen relatie met e-mailadres gevonden (eerst relaties synchroniseren).';
        }
        // Klanten: hoeveel, en één volledig (veldnamen voor het koppelen van relaties).
        const kl = await rlz.rlzVraag('GET', `/${a}/Customers?$top=3`);
        const klRijen = Array.isArray(kl.data) ? kl.data : (kl.data && kl.data.value) || [];
        tekst += `\n\n// Klanten (status ${kl.status}), eerste ${klRijen.length} volledig\n${JSON.stringify(kl.ok ? klRijen : kl.tekst, null, 1)}`;
        const gekoppeld = db.prepare('SELECT naam, rlz_id FROM klanten WHERE rlz_id IS NOT NULL ORDER BY naam LIMIT 1').get();
        if (gekoppeld) {
          const k = await rlz.rlzVraag('GET', `/${a}/Customers/${encodeURIComponent(gekoppeld.rlz_id)}`);
          tekst += `\n\n// Klant ${gekoppeld.naam} (door de app gekoppeld/aangemaakt), status ${k.status}\n${JSON.stringify(k.ok ? k.data : k.tekst, null, 1)}`;
        }
        // Waar bewaart Reeleezee het e-mailadres van een relatie? Een relatie mét e-mail volledig, plus mogelijke onderdelen.
        const metMail = (rlz.rlzCache().klanten || []).find((c) => c.email);
        if (metMail) {
          const id = encodeURIComponent(metMail.id);
          const d = await rlz.rlzVraag('GET', `/${a}/Customers/${id}`);
          tekst += `\n\n// Relatie met e-mail in de lijst: ${metMail.naam} (${metMail.email}), volledig (status ${d.status})\n${JSON.stringify(d.ok ? d.data : d.tekst, null, 1)}`;
          for (const deel of ['Addresses', 'CommunicationChannels', 'EmailAddresses', 'Contacts', 'ContactPersons']) {
            const r = await rlz.rlzVraag('GET', `/${a}/Customers/${id}/${deel}`);
            tekst += `\n\n// ${deel} (status ${r.status})\n${r.ok ? JSON.stringify(r.data, null, 1) : '–'}`;
          }
        }
        zetAppInstelling('rlz_voorbeeld', tekst.slice(0, 60000));
        return terugNaar(`${hier}?voorbeeld=1`, { ok: 'Voorbeeld opgehaald.' }), true;
      }
      return terugNaar(hier, {}), true;
    }
  }

  if (pathname === '/facturatie/instellingen') {
    if (!kan(gebruiker, 'facturatie', BEHEER)) return geenToegang(), true;
    if (methode === 'GET') return toon('Instellingen facturatie', pagInstellingen(gebruiker, url)), true;
    if (methode === 'POST') {
      const v = await h.leesFormulier(req);
      const tekstVelden = ['bedrijf_naam', 'bedrijf_adres', 'bedrijf_postcode', 'bedrijf_plaats', 'bedrijf_telefoon', 'bedrijf_email', 'bedrijf_website', 'bedrijf_kvk', 'bedrijf_btw', 'bedrijf_iban', 'bedrijf_bic', 'bedrijf_slogan', 'mail_onderwerp', 'mail_tekst', 'credit_onderwerp', 'credit_tekst'];
      // Een fout btw-nummer houdt de rest niet tegen: alles opslaan, btw-nummer
      // blijft dan het oude en er komt een melding.
      const btw = normaliseerBtw(v.bedrijf_btw);
      const btwFout = !!(v.bedrijf_btw && !btw);
      v.bedrijf_btw = btwFout ? inst('bedrijf_btw') : btw || '';
      for (const k of tekstVelden) zetAppInstelling(`fact_${k}`, String(v[k] || '').trim().slice(0, k.endsWith('tekst') ? 3000 : 200));
      zetAppInstelling('fact_bedrijf_voorwaarden', String(v.bedrijf_voorwaarden || '').trim().slice(0, 600));
      zetAppInstelling('fact_betaaltermijn', String(Math.min(365, Math.max(0, parseInt(v.betaaltermijn, 10) || 30))));
      const afzender = splitsAdressen(v.afzender)[0];
      if (afzender) zetAppInstelling('fact_afzender', afzender);
      zetAppInstelling('fact_vaste_cc', splitsAdressen(v.vaste_cc).join(', '));
      zetAppInstelling('fact_reeleezee_inbox', splitsAdressen(v.reeleezee_inbox).join(', '));
      const geldig = new Set(
        db.prepare('SELECT * FROM gebruikers WHERE actief = 1 AND verwijderd = 0').all().filter((u) => u.is_beheerder || (laadRechten(u).facturatie || 0) >= BEWERKEN).map((u) => u.id)
      );
      zetAppInstelling('fact_goedkeurders', (v._raw ? v._raw.getAll('goedkeurders') : []).filter((id) => geldig.has(id)).join(','));
      const jaar = huidigeDatum().slice(0, 4);
      const start = parseInt(v.startnummer, 10);
      zetAppInstelling(`fact_startnummer_${jaar}`, start > 0 && start < 100000 ? String(start) : '');
      logActie(gebruiker, 'Instellingen facturatie gewijzigd', 'facturatie');
      if (btwFout) return terugNaar('/facturatie/instellingen', { fout: 'De instellingen zijn opgeslagen, maar het btw-nummer niet: dat is ongeldig. Gebruik het formaat NL123456789B01.' }), true;
      return terugNaar('/facturatie/instellingen', { ok: 'Instellingen opgeslagen.' }), true;
    }
  }

  // ---- Eén factuur ----
  const m = pathname.match(/^\/facturatie\/([a-zA-Z0-9-]{8,64})(?:\/([a-z]+))?$/);
  if (!m) return false;
  const f = haalFactuur(m[1]);
  if (!f) return toon('Niet gevonden', '<div class="card"><h1>Factuur niet gevonden</h1></div>', 404), true;
  const actie = m[2] || '';
  const hier = `/facturatie/${f.id}`;

  if (!actie && methode === 'GET') return toon(factuurTitel(f), pagFactuur(f, gebruiker, url)), true;

  if (actie === 'pdf' && methode === 'GET') {
    let pdf;
    if (f.pdf_bestand) pdf = fs.readFileSync(bestandPadVoor(f.pdf_bestand));
    else if (f.herkomst === 'reeleezee') {
      // PDF nog niet binnen: nu proberen op te halen uit Reeleezee.
      const buf = f.rlz_id && rlz.rlzIngesteld() ? await rlzPdfVoor(f.rlz_id).catch(() => null) : null;
      if (!buf) return toon('PDF niet beschikbaar', `<div class="card"><h1>PDF niet beschikbaar</h1><p class="muted">Reeleezee geeft de PDF van deze factuur (nog) niet via de koppeling. Open hem in Reeleezee (boekstuk ${e(f.rlz_boekstuk || '')}).</p><p><a class="btn" href="/facturatie/${e(f.id)}">Terug</a></p></div>`, 404), true;
      db.prepare('UPDATE facturen SET pdf_bestand = ? WHERE id = ?').run(bewaarPdf(f.nummer, buf), f.id);
      pdf = buf;
    } else {
      const creditVan = f.credit_van_id ? haalFactuur(f.credit_van_id) : null;
      // Voorbeeld = precies de factuur zoals hij bij versturen wordt: zelfde
      // opmaak, zonder "concept", met het nummer dat hij dan (naar verwachting) krijgt.
      const vandaag = huidigeDatum();
      pdf = maakFactuurPdf({ f: { ...f, nummer: volgendNummer(vandaag.slice(0, 4)), factuurdatum: vandaag, vervaldatum: plusDagen(vandaag, Number(f.betaaltermijn) || 30) }, klant: klantVoorFactuur(f), bedrijf: bedrijf(), regels: haalRegels(f.id), creditVanNummer: creditVan?.nummer, voorbeeld: true });
    }
    // Eigen PDF: geen CSP (de PDF-weergave van de browser weigert die) en
    // SAMEORIGIN, zodat de factuurkaart hem in een iframe kan tonen.
    res.removeHeader('Content-Security-Policy');
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${url.searchParams.get('download') === '1' ? 'attachment' : 'inline'}; filename="${f.nummer || 'concept'}.pdf"`,
      'Cache-Control': 'private, no-store',
      'X-Frame-Options': 'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(pdf);
    return true;
  }
  if (actie === 'reeleezeexml' && methode === 'GET') {
    if (!f.nummer) return terugNaar(hier, { fout: 'De Reeleezee-XML bestaat pas als de factuur definitief is.' }), true;
    res.writeHead(200, {
      'Content-Type': 'application/xml',
      'Content-Disposition': `attachment; filename="Factuur_${f.nummer}.xml"`,
      'Cache-Control': 'private, no-store',
    });
    res.end(reeleezeeXml(f));
    return true;
  }
  if (actie === 'ubl' && methode === 'GET') {
    if (!f.ubl_bestand) return terugNaar(hier, { fout: 'Het UBL-bestand bestaat pas als de factuur definitief is.' }), true;
    res.writeHead(200, {
      'Content-Type': 'application/xml',
      'Content-Disposition': `attachment; filename="${f.nummer}.xml"`,
      'Cache-Control': 'private, no-store',
    });
    res.end(actueleUbl(f));
    return true;
  }

  if (methode !== 'POST') return false;
  const v = await h.leesFormulier(req);
  if (f.herkomst === 'reeleezee' && !['rlzstatus', 'naarklant'].includes(actie)) return terugNaar(hier, { fout: 'Deze factuur komt uit Reeleezee en kan hier alleen worden ingezien.' }), true;

  if (actie === 'opslaan') {
    if (f.status !== 'concept') return terugNaar(hier, { fout: 'Alleen een concept kan worden aangepast.' }), true;
    const a = (k) => (v._raw ? v._raw.getAll(k) : []);
    const ids = a('regel_id');
    const wis = new Set(a('regel_wis'));
    const bestaand = new Map(haalRegels(f.id).map((r) => [r.id, r]));
    const geldigeGb = new Set(db.prepare('SELECT id FROM grootboekrekeningen').all().map((g) => String(g.id)));
    db.exec('BEGIN IMMEDIATE');
    try {
      const vers = db.prepare('SELECT status, nummer, verzenden_bezig FROM facturen WHERE id = ?').get(f.id);
      if (!vers || vers.status !== 'concept' || vers.nummer || vers.verzenden_bezig) {
        db.exec('ROLLBACK');
        return terugNaar(hier, { fout: 'Alleen een concept kan worden aangepast.' }), true;
      }
      db.prepare("UPDATE facturen SET referentie_niveau = ? WHERE id = ?").run(v.referentie_niveau === 'regel' ? 'regel' : 'hoofd', f.id);
      db.prepare("UPDATE facturen SET betaaltermijn = ?, uw_referentie = ?, onze_referentie = ?, opmerking = ?, taal = COALESCE(?, taal), bijgewerkt_op = datetime('now') WHERE id = ?").run(
        Math.min(365, Math.max(0, parseInt(v.betaaltermijn, 10) || 30)),
        String(v.uw_referentie || '').trim().slice(0, 100) || null,
        String(v.onze_referentie || '').trim().slice(0, 100) || null,
        String(v.opmerking || '').trim().slice(0, 1000) || null,
        v.taal ? taalCode(v.taal) : null,
        f.id
      );
      const vrijTeGeven = [];
      const vals = { ref: a('regel_referentie'), datum: a('regel_datum'), oms: a('regel_omschrijving'), aantal: a('regel_aantal'), eenheid: a('regel_eenheid'), prijs: a('regel_prijs'), btw: a('regel_btw'), gb: a('regel_grootboek') };
      let volgorde = 0;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        if (id && !bestaand.has(id)) continue; // regel van een andere factuur: negeren
        if (id && wis.has(id)) {
          const oud = bestaand.get(id);
          db.prepare('DELETE FROM factuurregels WHERE id = ? AND factuur_id = ?').run(id, f.id);
          if (oud.bron_id) vrijTeGeven.push([oud.bron_type, oud.bron_id]);
          continue;
        }
        const oms = String(vals.oms[i] || '').trim();
        if (!id && !oms) continue; // lege nieuwe regel
        const aantal = getal(vals.aantal[i], 1);
        const prijs = getal(vals.prijs[i], 0);
        const code = BTW[vals.btw[i]] ? vals.btw[i] : 'hoog';
        const gb = geldigeGb.has(String(vals.gb[i])) ? Number(vals.gb[i]) : null;
        if (id) {
          db.prepare(
            'UPDATE factuurregels SET volgorde = ?, datum = ?, omschrijving = ?, aantal = ?, eenheid = ?, prijs = ?, btw_code = ?, btw_percentage = ?, bedrag_excl = ?, grootboek_id = ?, referentie = ? WHERE id = ? AND factuur_id = ?'
          ).run(volgorde++, vals.datum[i] || null, oms.slice(0, 500) || 'Regel', r2(aantal), String(vals.eenheid[i] || '').slice(0, 20) || null, r2(prijs), code, BTW[code].pct, r2(aantal * prijs), gb, String(vals.ref[i] || '').trim().slice(0, 100) || null, id, f.id);
        } else {
          voegRegelToe(f.id, { datum: vals.datum[i] || null, omschrijving: oms, aantal, eenheid: vals.eenheid[i], prijs, btw_code: code, grootboek_id: gb, referentie: vals.ref[i] }, volgorde++);
        }
      }
      for (const [type, bid] of vrijTeGeven) bronVrijIndienLos(type, bid, f.id);
      herberekenTotalen(f.id);
      db.exec('COMMIT');
    } catch (fout) {
      db.exec('ROLLBACK');
      throw fout;
    }
    log(f, gebruiker, 'Concept bijgewerkt');
    return terugNaar(hier, { ok: 'Opgeslagen.' }), true;
  }

  if (actie === 'wissen') {
    if (f.status !== 'concept') return terugNaar(hier, { fout: 'Alleen een concept kan worden verwijderd.' }), true;
    try {
      wisConcept(f, gebruiker);
    } catch (fout) {
      return terugNaar(hier, { fout: fout.message }), true;
    }
    return terugNaar('/facturatie?tab=concept', { ok: 'Concept verwijderd; de ritten en uren staan weer bij "Klaar om te factureren".' }), true;
  }

  if (actie === 'aanbieden') {
    if (f.status !== 'concept') return terugNaar(hier, { fout: 'Deze factuur is geen concept meer.' }), true;
    const goedkeurders = goedkeurderIds();
    if (!goedkeurders.length) return terugNaar(hier, { fout: 'Er zijn geen goedkeurders ingesteld; je kunt hem direct versturen.' }), true;
    const mist = ontbrekendeGegevens(f, adresAangevuld(db.prepare('SELECT * FROM klanten WHERE id = ?').get(f.klant_id)));
    if (mist.length) return terugNaar(hier, { fout: `Nog niet compleet: ${mist.join(', ')}.` }), true;
    try {
      creditControle(f);
    } catch (fout) {
      return terugNaar(hier, { fout: fout.message }), true;
    }
    if (!db.prepare("UPDATE facturen SET status = 'ter_goedkeuring', bijgewerkt_op = datetime('now') WHERE id = ? AND status = 'concept'").run(f.id).changes) {
      return terugNaar(hier, { fout: 'Deze factuur is geen concept meer.' }), true;
    }
    db.prepare('DELETE FROM factuur_goedkeuringen WHERE factuur_id = ?').run(f.id);
    log(f, gebruiker, 'Ter goedkeuring aangeboden');
    for (const id of goedkeurders) {
      if (id === gebruiker.id) continue;
      stuurPushNaarGebruiker(id, { titel: 'Factuur ter goedkeuring', tekst: `${f.klant_naam || 'Factuur'} – ${euro(f.bedrag_incl)}`, url: hier }).catch(() => {});
    }
    return terugNaar(hier, { ok: 'Ter goedkeuring aangeboden. De goedkeurders hebben een melding gekregen.' }), true;
  }

  if (actie === 'goedkeuren') {
    if (haalFactuur(f.id).status !== 'ter_goedkeuring') return terugNaar(hier, { fout: 'Deze factuur staat niet ter goedkeuring.' }), true;
    const goedkeurders = goedkeurderIds();
    if (!goedkeurders.includes(gebruiker.id)) return terugNaar(hier, { fout: 'Je bent geen goedkeurder van facturen.' }), true;
    db.prepare('INSERT OR IGNORE INTO factuur_goedkeuringen (factuur_id, gebruiker_id, goedgekeurd_op) VALUES (?, ?, ?)').run(f.id, gebruiker.id, new Date().toISOString());
    log(f, gebruiker, 'Goedgekeurd');
    const akkoord = new Set(db.prepare('SELECT gebruiker_id FROM factuur_goedkeuringen WHERE factuur_id = ?').all(f.id).map((r) => r.gebruiker_id));
    if (goedkeurders.every((id) => akkoord.has(id))) {
      try {
        const verstuurd = await verstuur(f, gebruiker);
        return terugNaar(hier, { ok: `Goedgekeurd en verstuurd: factuur ${verstuurd.nummer}.${rlzMelding(verstuurd.id)}` }), true;
      } catch (fout) {
        return terugNaar(hier, { fout: fout.message }), true;
      }
    }
    return terugNaar(hier, { ok: 'Goedgekeurd. Wacht nog op de andere goedkeurder(s).' }), true;
  }

  if (actie === 'terugsturen') {
    if (f.status !== 'ter_goedkeuring') return terugNaar(hier, { fout: 'Deze factuur staat niet ter goedkeuring.' }), true;
    if (!(goedkeurderIds().includes(gebruiker.id) || f.aangemaakt_door === gebruiker.id || kan(gebruiker, 'facturatie', BEHEER))) return geenToegang(), true;
    if (!db.prepare("UPDATE facturen SET status = 'concept', bijgewerkt_op = datetime('now') WHERE id = ? AND status = 'ter_goedkeuring' AND verzenden_bezig = 0").run(f.id).changes) {
      return terugNaar(hier, { fout: 'Deze factuur wordt al verstuurd.' }), true;
    }
    db.prepare('DELETE FROM factuur_goedkeuringen WHERE factuur_id = ?').run(f.id);
    log(f, gebruiker, 'Teruggestuurd naar concept', String(v.reden || '').slice(0, 300) || null);
    if (f.aangemaakt_door && f.aangemaakt_door !== gebruiker.id) {
      stuurPushNaarGebruiker(f.aangemaakt_door, { titel: 'Factuur teruggestuurd', tekst: `${f.klant_naam || ''}${v.reden ? `: ${String(v.reden).slice(0, 100)}` : ''}`, url: hier }).catch(() => {});
    }
    return terugNaar(hier, { ok: 'Teruggestuurd naar concept.' }), true;
  }

  if (actie === 'naarklant') {
    if (!f.nummer || !['verstuurd', 'betaald', 'definitief'].includes(f.status)) return terugNaar(hier, { fout: 'Alleen een verstuurde of definitieve factuur kan opnieuw naar de klant.' }), true;
    const r = await stuurNaarKlantOpnieuw(f, gebruiker, { naar: splitsAdressen(v.naar), cc: v.cc === '1' });
    return terugNaar(hier, r.ok ? { ok: `Factuur ${f.nummer} opnieuw verstuurd naar ${r.naar.join(', ')}.${r.testmodus ? ' (testmodus: mail staat in het log)' : ''}` } : { fout: r.fout }), true;
  }
  if (actie === 'versturen') {
    const magDirect = f.status === 'definitief' || (['concept', 'ter_goedkeuring'].includes(f.status) && !goedkeurderIds().length);
    if (!magDirect) return terugNaar(hier, { fout: f.status === 'concept' ? 'Deze factuur moet eerst worden goedgekeurd.' : 'Deze factuur is al verstuurd.' }), true;
    try {
      const verstuurd = await verstuur(f, gebruiker);
      return terugNaar(hier, { ok: `Factuur ${verstuurd.nummer} is verstuurd.${rlzMelding(verstuurd.id)}` }), true;
    } catch (fout) {
      return terugNaar(hier, { fout: fout.message }), true;
    }
  }

  // Definitief maken zonder te mailen: nummer, PDF en XML (UBL) worden gemaakt.
  if (actie === 'definitief') {
    if (!['concept'].includes(f.status) || goedkeurderIds().length) return terugNaar(hier, { fout: 'Deze factuur kan nu niet definitief gemaakt worden.' }), true;
    try {
      const def = maakDefinitief(f, gebruiker);
      let extra = '';
      if (appInstelling('rlz_auto') !== '0' && rlz.rlzIngesteld()) {
        const r = await stuurNaarReeleezeeApi(haalFactuur(def.id), gebruiker).catch((x) => ({ ok: false, fout: x.message }));
        extra = r.ok && !r.waarschuwing ? ' Hij staat ook in Reeleezee.' : ` Naar Reeleezee lukte niet: ${r.waarschuwing || r.fout}`;
      }
      return terugNaar(hier, { ok: `Factuur ${def.nummer} is definitief.${extra}` }), true;
    } catch (fout) {
      return terugNaar(hier, { fout: fout.message }), true;
    }
  }

  if (actie === 'rlzstatus') {
    const st = await rlzStatusVanFactuur(f, gebruiker);
    if (st.bestaat === false) return terugNaar(hier, { ok: 'Deze factuur staat niet meer in Reeleezee. Je kunt hem opnieuw sturen.' }), true;
    if (st.bestaat === null) return terugNaar(hier, { fout: st.fout || 'Status ophalen lukte niet.' }), true;
    return terugNaar(hier, { ok: `Status bijgewerkt: ${rlzStatusTekst(haalFactuur(f.id))}${st.boekstuk ? `, boekstuk ${st.boekstuk}` : ''}.${st.betaald ? ' Op betaald gezet.' : ''}` }), true;
  }
  if (actie === 'rlzapi') {
    if (!f.nummer) return terugNaar(hier, { fout: 'De factuur is nog niet definitief.' }), true;
    const r = await stuurNaarReeleezeeApi(haalFactuur(f.id), gebruiker);
    if (r.ok && r.waarschuwing) return terugNaar(hier, { fout: r.waarschuwing }), true;
    return terugNaar(hier, r.ok ? { ok: r.definitief ? 'In Reeleezee gezet en definitief gemaakt.' : 'Als concept-verkoopfactuur in Reeleezee gezet.' } : { fout: r.fout }), true;
  }
  if (actie === 'reeleezee') {
    if (!f.nummer) return terugNaar(hier, { fout: 'De factuur is nog niet definitief.' }), true;
    const r = await stuurNaarReeleezee(haalFactuur(f.id), gebruiker);
    return terugNaar(hier, r.ok ? { ok: 'Naar Reeleezee gestuurd.' } : { fout: r.fout || 'Versturen naar Reeleezee is mislukt.' }), true;
  }

  if (actie === 'betaald') {
    if (!['verstuurd', 'definitief'].includes(f.status)) return terugNaar(hier, { fout: 'Deze factuur kan niet op betaald.' }), true;
    const datum = /^\d{4}-\d{2}-\d{2}$/.test(v.datum || '') ? v.datum : huidigeDatum();
    db.prepare("UPDATE facturen SET status = 'betaald', betaald_op = ? WHERE id = ?").run(datum, f.id);
    log(f, gebruiker, 'Betaald', datumNl(datum));
    return terugNaar(hier, { ok: 'Gemarkeerd als betaald.' }), true;
  }
  if (actie === 'open') {
    if (f.status !== 'betaald') return terugNaar(hier, {}), true;
    db.prepare("UPDATE facturen SET status = CASE WHEN verstuurd_op IS NULL THEN 'definitief' ELSE 'verstuurd' END, betaald_op = NULL WHERE id = ?").run(f.id);
    log(f, gebruiker, 'Terug naar open');
    return terugNaar(hier, { ok: 'Staat weer open.' }), true;
  }

  if (actie === 'crediteren') {
    if (!kan(gebruiker, 'facturatie', BEHEER)) return geenToegang(), true;
    if (!f.nummer || f.soort !== 'factuur') return terugNaar(hier, { fout: 'Alleen een definitieve factuur kan worden gecrediteerd.' }), true;
    const openCredit = db.prepare("SELECT id FROM facturen WHERE credit_van_id = ? AND nummer IS NULL").get(f.id);
    if (openCredit) return h.redirect(res, `/facturatie/${openCredit.id}?fout=${encodeURIComponent('Er staat al een conceptcreditfactuur voor deze factuur klaar.')}`), true;
    const ruimte = creditRuimte(f);
    if (ruimte < 0.01) return terugNaar(hier, { fout: `Factuur ${f.nummer} is al volledig gecrediteerd. Nog een keer crediteren kan niet.` }), true;
    const eerder = alGecrediteerd(f.id);
    const id = maakConcept({ klantId: f.klant_id, gebruiker, soort: 'credit', creditVanId: f.id, bronnenVrijgeven: v.vrijgeven === '1' });
    haalRegels(f.id).forEach((r, i) =>
      voegRegelToe(
        id,
        { datum: r.datum, omschrijving: r.omschrijving, aantal: r.aantal, eenheid: r.eenheid, prijs: -r.prijs, btw_code: r.btw_code, grootboek_id: r.grootboek_id, bron_type: r.bron_type, bron_id: r.bron_id, referentie: r.referentie },
        i
      )
    );
    db.prepare('UPDATE facturen SET uw_referentie = ?, onze_referentie = ?, opmerking = ?, taal = ?, referentie_niveau = ? WHERE id = ?').run(
      f.uw_referentie,
      f.onze_referentie,
      tekst(f.taal).creditering(f.nummer),
      taalCode(f.taal),
      f.referentie_niveau || 'hoofd',
      id
    );
    herberekenTotalen(id);
    log(id, gebruiker, 'Creditconcept gemaakt', `Voor factuur ${f.nummer}`);
    log(f, gebruiker, 'Creditfactuur aangemaakt (concept)');
    if (eerder > 0.004)
      return h.redirect(res, `/facturatie/${id}?fout=${encodeURIComponent(`Let op: factuur ${f.nummer} is al voor ${euro(eerder)} gecrediteerd. Je kunt nog maximaal ${euro(ruimte)} crediteren; pas de regels aan, anders kan deze credit niet definitief worden.`)}`), true;
    return h.redirect(res, `/facturatie/${id}`), true;
  }

  return false;
}

/** Klantgegevens voor facturatie (formulier op de klantpagina). */
export function klantFactuurFormHtml(klant, { bewerkbaar = true } = {}) {
  const v = (k) => e(klant[k] || '');
  const dis = bewerkbaar ? '' : ' disabled';
  return `<section class="card form" id="factuurgegevens">
  <h2>Factuurgegevens</h2>
  <form method="post" action="/planner/klanten/${e(klant.id)}/gegevens" class="form">
    <div class="fgrid">
      <label class="f">Naam<input type="text" name="naam" value="${v('naam')}" required maxlength="120"${dis}></label>
      <label class="f full">Adres (straat en huisnummer)<textarea name="adres" rows="2" maxlength="300"${dis}>${v('adres')}</textarea></label>
      <label class="f">Postcode<input type="text" name="postcode" value="${v('postcode')}" maxlength="12"${dis}></label>
      <label class="f">Plaats<input type="text" name="plaats" value="${v('plaats')}" maxlength="80"${dis}></label>
      <label class="f">Land (code)<input type="text" name="land" value="${e(klant.land || 'NL')}" maxlength="2" pattern="[A-Za-z]{2}"${dis}></label>
      <label class="f">Telefoon<input type="text" name="telefoon" value="${v('telefoon')}" maxlength="40"${dis}></label>
      <label class="f">Algemeen e-mailadres<input type="email" name="email" value="${v('email')}" maxlength="200"${dis}></label>
      <label class="f">Factuur-e-mailadres<input type="text" name="factuur_email" value="${v('factuur_email')}" maxlength="300" placeholder="facturen@klant.nl; boekhouding@klant.nl"${dis}></label>
      <label class="f">KvK-nummer<input type="text" name="kvk_nummer" value="${v('kvk_nummer')}" maxlength="20"${dis}></label>
      <label class="f">Btw-nummer<input type="text" name="btw_nummer" value="${v('btw_nummer')}" maxlength="30"${dis}></label>
      <label class="f">Betaaltermijn (dagen, leeg = standaard)<input type="number" min="0" max="365" name="betaaltermijn" value="${klant.betaaltermijn ?? ''}"${dis}></label>
      <label class="f">Taal van facturen<select name="taal"${dis}>${TALEN.map(([k, l]) => `<option value="${k}" ${taalCode(klant.taal) === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="f">Btw-regeling<select name="btw_regeling"${dis}>${BTW_REGELINGEN.map(([k, l]) => `<option value="${k}" ${(klant.btw_regeling || 'nl') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>
    ${bewerkbaar ? '<div class="actions"><button class="btn primary">Opslaan</button></div>' : ''}
  </form>
</section>`;
}
