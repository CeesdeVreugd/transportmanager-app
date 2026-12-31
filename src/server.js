import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import db, { hashWachtwoord, nieuweId, zorgVoorEersteBeheerder, volgendRitnummer, appInstelling, zetAppInstelling } from './db.js';
import { zetBeveiligingsHeaders, herkomstToegestaan, schoonParams, schoonVeld, binnenLimiet } from './beveiliging.js';
import { behandelRlzSync, syncBinnenkort, startSyncTimer } from './rlzsync.js';
import { huidigeGebruiker, sessieStatus, behandelInloggen, meldAlleApparatenAf, stuurWelkomstmail, logActie } from './inloggen.js';
import { kan, vereisteVoorPad, synchroniseerRolKolom, laadRechten, LEZEN, BEWERKEN, BEHEER } from './rechten.js';
import { behandelBeheer, beheerTabs, isAdminEmail } from './beheer.js';
import { behandelRitten, ritOpbrengst } from './ritten.js';
import { behandelAdres } from './adres.js';
import { behandelViewers, registreerBron } from './viewers.js';
import { rijtijdStatus } from './rijtijden.js';
import { behandelUrenbeheer, startUurkaartPlanner, uurkaartKopHtml, uurkaartVoorDag } from './urenbeheer.js';
import { behandelFacturatie, klantFactuurFormHtml, normaliseerBtw, adresAangevuld, rlzBetaalstatus, rlzFacturenOphalen, rlzGrootboekSync } from './facturatie.js';
import { layout, escapeHtml, APP_VERSIE } from './render.js';
import branding from './branding.js';
import { berekenAfstandKm, routeBerekeningActief, plaatsBijCoordinaten } from './routing.js';
import { leesMultipart } from './multipart.js';
import { slaBestandOp, bestandPad, bestandBestaat, bestandTypeUitInhoud, UPLOAD_FOUT } from './opslag.js';
import { emailNotificatiesActief, stuurKlantEmail } from './email.js';
import { huidigeTijd, huidigeDatum, huidigeDagVanWeek, minutenTussen, addDagen, weekBereikVanDatum, maandBereikVanDatum, tijdNaarMinuten, opdrachtTijdlijn, lokaleTijd, lokaleDatum, geldigTijdverschil, dubbeleMinuten } from './tijd.js';
import { pushVapidGeconfigureerd, vapidPublicKey, slaPushAbonnementOp, verwijderPushAbonnement, stuurPushNaarGebruiker } from './push.js';
import { maakBackup, lijstBackups, backupBestandPad, startAutomatischeBackups, uploadBackupNaarOneDrive } from './backup.js';
import { PdfDocument } from './pdf.js';
import {
  zetDatabaseKlaarVoorHerstel,
  herstartBinnenkort,
  startBestandenOphalen,
  bestandenOphaalStatus,
  aantalOntbrekendeBestanden,
} from './migratie.js';
import {
  oneDriveGeconfigureerd,
  oneDriveGekoppeld,
  oneDriveLoskoppelen,
  startDeviceCodeFlow,
  controleerDeviceCodeFlow,
} from './onedrive.js';
import {
  pagRittenOverzicht,
  pagRitFormulier,
  pagVoertuigen,
  pagKlanten,
  pagChauffeurs,
  pagChauffeurDashboard,
  pagChauffeurRitopdrachten,
  pagChauffeurMeldingen,
  pagChauffeurWeekoverzicht,
  pagUrenregistratie,
  pagWerkdagDetail,
  pagWerkdagNieuw,
  pagTaakDetail,
  pagTarieven,
  pagFinancieelOverzicht,
  pagKlantDetail,
  pagWeekUitdraai,
  pagVoertuigDetail,
  pagIncidenten,
  pagDashboard,
  pagPrijscalculator,
  pagBackups,
  pagOneDriveKoppelen,
  HERINNERING_TYPE_LABEL,
} from './pages.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const POORT = process.env.PORT || 3000;

// Tijdelijke, in-memory status van een lopende OneDrive-koppelpoging
// (device-code-flow). Er is maar één planner-omgeving, dus één globale
// variabele is voldoende — verdwijnt bij een herstart, dan moet de planner
// gewoon opnieuw op "Koppel OneDrive" klikken.
let oneDriveKoppelState = null;

const STATISCHE_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
};

function leesBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let grootte = 0;
    let te_groot = false;
    const MAX = 1024 * 1024; // 1MB is ruim genoeg voor deze formulieren
    req.on('data', (chunk) => {
      grootte += chunk.length;
      if (grootte > MAX) {
        // Rest negeren (niet bewaren) en netjes 413 laten antwoorden.
        if (!te_groot) {
          te_groot = true;
          reject(new Error('Body te groot'));
        }
        return;
      }
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function leesFormulier(req) {
  const contentType = req.headers['content-type'] || '';
  const ruw = await leesBody(req);
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = schoonParams(new URLSearchParams(ruw));
    const obj = Object.fromEntries(params);
    // Voor velden die meerdere waarden kunnen hebben (bijv. aangevinkte
    // checkboxes met dezelfde 'name'), gaat fromEntries verloren — bewaar
    // daarom ook de ruwe params zodat getAll() gebruikt kan worden.
    Object.defineProperty(obj, '_raw', { value: params, enumerable: false });
    return obj;
  }
  return {};
}

function alleWaarden(v, veld) {
  return v && v._raw ? v._raw.getAll(veld) : [];
}

async function leesJson(req) {
  const ruw = await leesBody(req);
  try {
    return JSON.parse(ruw || '{}');
  } catch {
    return {};
  }
}

function stuurJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function stuurHtml(res, statusCode, html, extraHeaders = {}) {
  // no-store: de telefoon mag een pagina nooit uit het geheugen tonen zonder
  // eerst bij de server te checken of de app nog ontgrendeld is.
  res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(html);
}

function redirect(res, locatie, extraHeaders = {}) {
  res.writeHead(302, { Location: locatie, ...extraHeaders });
  res.end();
}


// Geüploade bestanden (/bestanden/…): planning/wagenpark/chauffeurs, of de
// chauffeur van wie de melding of de taak is.
function magGeuploadBestandZien(gebruiker, naam) {
  if (!gebruiker) return false;
  if (kan(gebruiker, 'planning') || kan(gebruiker, 'wagenpark') || kan(gebruiker, 'chauffeurs')) return true;
  return !!(
    db.prepare('SELECT 1 FROM incidenten WHERE foto_bestandsnaam = ? AND chauffeur_id = ?').get(naam, gebruiker.id) ||
    db
      .prepare(
        `SELECT 1 FROM taak_documenten d JOIN taken t ON t.id = d.taak_id JOIN routes r ON r.id = t.route_id
         WHERE d.bestandsnaam = ? AND r.chauffeur_id = ?`
      )
      .get(naam, gebruiker.id)
  );
}
registreerBron(/^\/bestanden\/([^/]+)$/, (m, gebruiker) => {
  let naam;
  try {
    naam = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  if (!magGeuploadBestandZien(gebruiker, naam) || !bestandBestaat(naam)) return null;
  return { data: fs.readFileSync(bestandPad(naam)), naam: path.basename(naam) };
});

function serveerStatischBestand(req, res, pathname) {
  const veiligPad = path.normalize(pathname).replace(/^([./\\])+/, '');
  const volledigPad = path.join(PUBLIC_DIR, veiligPad);
  if (!volledigPad.startsWith(PUBLIC_DIR + path.sep)) {
    stuurHtml(res, 403, 'Verboden');
    return true;
  }
  if (!fs.existsSync(volledigPad) || !fs.statSync(volledigPad).isFile()) {
    return false;
  }
  const ext = path.extname(volledigPad);
  const contentType = STATISCHE_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=300' });
  const stroom = fs.createReadStream(volledigPad);
  stroom.on('error', () => res.destroy());
  stroom.pipe(res);
  return true;
}

// ---- Data-helpers ----
function haalRitten({ datum } = {}) {
  const basisQuery = `
    SELECT r.*, k.naam AS klant_naam, v.kenteken AS kenteken, c.naam AS chauffeur_naam,
      (SELECT COUNT(*) FROM rit_stops st WHERE st.rit_id = r.id) AS aantal_stops
    FROM ritten r
    LEFT JOIN klanten k ON k.id = r.klant_id
    LEFT JOIN voertuigen v ON v.id = r.voertuig_id
    LEFT JOIN gebruikers c ON c.id = r.chauffeur_id
  `;
  if (datum) {
    return db.prepare(`${basisQuery} WHERE r.datum = ? ORDER BY r.datum, r.aangemaakt_op`).all(datum);
  }
  return db.prepare(`${basisQuery} ORDER BY r.datum DESC, r.aangemaakt_op DESC LIMIT 200`).all();
}

function haalKlantenMetTariefAantal() {
  return db
    .prepare(
      `SELECT k.*, (SELECT COUNT(*) FROM tariefafspraken t WHERE t.klant_id = k.id) AS aantal_tarieven
       FROM klanten k ORDER BY k.naam`
    )
    .all();
}

function haalToltarieven({ alleenActief = false } = {}) {
  if (alleenActief) {
    return db.prepare('SELECT * FROM toltarieven WHERE actief = 1 ORDER BY omschrijving').all();
  }
  return db.prepare('SELECT * FROM toltarieven ORDER BY omschrijving').all();
}

function haalInstellingen() {
  return (
    db.prepare('SELECT * FROM instellingen WHERE id = 1').get() || {
      marge_percentage: 20,
      brandstof_per_km: 0,
      banden_per_km: 0,
      onderhoud_per_km: 0,
      afschrijving_per_km: 0,
      uurloon: 0,
      verzekering_per_maand: 0,
      wegenbelasting_per_maand: 0,
      overige_kosten_per_maand: 0,
      verwachte_uren_per_maand: 160,
    }
  );
}

// Werkelijke kostprijs per km: alles wat meeschaalt met hoeveel er gereden
// wordt (brandstof, bandenslijtage, onderhoud/reparatie, afschrijving).
function berekenKostprijsPerKm(instellingen = haalInstellingen()) {
  return (
    (instellingen.brandstof_per_km || 0) +
    (instellingen.banden_per_km || 0) +
    (instellingen.onderhoud_per_km || 0) +
    (instellingen.afschrijving_per_km || 0)
  );
}

// Werkelijke kostprijs per gewerkt uur: het eigen uurloon plus de vaste
// maandlasten (verzekering, wegenbelasting, overig), omgerekend naar een
// uurbedrag via het verwachte aantal werkuren per maand.
function berekenKostprijsPerUur(instellingen = haalInstellingen()) {
  const vasteMaandlasten =
    (instellingen.verzekering_per_maand || 0) + (instellingen.wegenbelasting_per_maand || 0) + (instellingen.overige_kosten_per_maand || 0);
  const verwachteUren = instellingen.verwachte_uren_per_maand || 0;
  const vasteLastenPerUur = verwachteUren > 0 ? vasteMaandlasten / verwachteUren : 0;
  return (instellingen.uurloon || 0) + vasteLastenPerUur;
}

function haalTolLandtarieven({ alleenActief = false } = {}) {
  if (alleenActief) {
    return db.prepare('SELECT * FROM tol_landtarieven WHERE actief = 1 ORDER BY land').all();
  }
  return db.prepare('SELECT * FROM tol_landtarieven ORDER BY land').all();
}

function haalTolTariefVoorLand(land) {
  return db.prepare('SELECT * FROM tol_landtarieven WHERE land = ? AND actief = 1').get(land);
}

// Slaat de handmatig ingevulde land/km-regels van een opdracht op (met het op
// dat moment geldende tarief als snapshot) en telt de totale tolkosten op de
// opdracht zelf op, zodat die meetelt in de kostenberekening.
function slaOpdrachtTolOp(opdrachtId, landKmRegels) {
  let totaal = 0;
  for (const { land, km } of landKmRegels) {
    if (!land || !km || km <= 0) continue;
    const tarief = haalTolTariefVoorLand(land);
    const centPerKm = tarief ? tarief.cent_per_km : 0;
    const bedrag = Math.round(((km * centPerKm) / 100) * 100) / 100;
    totaal += bedrag;
    db.prepare(
      'INSERT INTO opdracht_tol_km (id, opdracht_id, land, km, cent_per_km, bedrag) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(nieuweId(), opdrachtId, land, km, centPerKm, bedrag);
  }
  if (totaal > 0) {
    db.prepare('UPDATE opdrachten SET tolkosten = tolkosten + ? WHERE id = ?').run(Math.round(totaal * 100) / 100, opdrachtId);
  }
}

function haalGeselecteerdeTolIds(ritId) {
  if (!ritId) return [];
  return db
    .prepare('SELECT tol_id FROM rit_tol WHERE rit_id = ?')
    .all(ritId)
    .map((r) => r.tol_id)
    .filter(Boolean);
}

// Slaat op welke toltarieven bij een rit horen (met bedrag-snapshot) en geeft
// de som van de tolkosten terug.
function verwerkTolSelectie(ritId, tolIds) {
  db.prepare('DELETE FROM rit_tol WHERE rit_id = ?').run(ritId);
  let totaal = 0;
  for (const tolId of tolIds) {
    const tol = db.prepare('SELECT * FROM toltarieven WHERE id = ?').get(tolId);
    if (!tol) continue;
    db.prepare('INSERT INTO rit_tol (id, rit_id, tol_id, omschrijving, bedrag) VALUES (?, ?, ?, ?, ?)').run(
      nieuweId(),
      ritId,
      tol.id,
      tol.omschrijving,
      tol.bedrag
    );
    totaal += tol.bedrag;
  }
  return Math.round(totaal * 100) / 100;
}

function berekenKostprijs({ afstandKm, voertuigId, tolkosten }) {
  const voertuig = voertuigId ? db.prepare('SELECT * FROM voertuigen WHERE id = ?').get(voertuigId) : null;
  const kostprijsPerKm = voertuig ? voertuig.kostprijs_per_km : 0;
  const afstand = Number(afstandKm) || 0;
  const kostprijs = afstand * kostprijsPerKm + (Number(tolkosten) || 0);
  return Math.round(kostprijs * 100) / 100;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// ---- Prijscalculator: complete offerte-berekening los van een geplande rit.
// Houdt rekening met verplichte EU-rusttijden (45 min pauze per 4,5u rijden,
// max. 9u rijden per dag), tol, ADR, koeltransport, wachttijd en
// chauffeursvergoeding/overnachting. Geen vignetten (bewust weggelaten).
function berekenPrijsOfferte(v) {
  const afstand = Number(v.afstand_km) || 0;
  const leegKm = Number(v.leeg_km) || 0;
  const totaalKm = afstand + leegKm;
  const kostprijsPerKm = Number(v.kostprijs_per_km) || 0;
  const basisKosten = totaalKm * kostprijsPerKm;

  const tolIds = alleWaarden(v, 'tol_ids');
  let tolkosten = 0;
  const tolOmschrijvingen = [];
  for (const tolId of tolIds) {
    const tol = db.prepare('SELECT * FROM toltarieven WHERE id = ?').get(tolId);
    if (!tol) continue;
    tolkosten += tol.bedrag;
    tolOmschrijvingen.push(tol.omschrijving);
  }

  const adr = v.adr === '1' || v.adr === 'on';
  const adrPercentage = Number(v.adr_percentage) || 0;
  const adrToeslag = adr ? round2(basisKosten * (adrPercentage / 100)) : 0;

  const koel = v.koeltransport === '1' || v.koeltransport === 'on';
  const koelPercentage = Number(v.koel_percentage) || 0;
  const koelToeslag = koel ? round2(basisKosten * (koelPercentage / 100)) : 0;

  const wachttijdUren = Number(v.wachttijd_uren) || 0;
  const wachttijdTarief = Number(v.wachttijd_tarief) || 0;
  const wachttijdToeslag = round2(wachttijdUren * wachttijdTarief);

  const gemiddeldeSnelheid = Number(v.gemiddelde_snelheid) || 70;
  const rijtijdUren = gemiddeldeSnelheid > 0 ? totaalKm / gemiddeldeSnelheid : 0;
  const aantalPauzes = Math.floor(rijtijdUren / 4.5);
  const rijdagen = Math.max(1, Math.ceil(rijtijdUren / 9));
  const geschatteOvernachtingen = Math.max(0, rijdagen - 1);

  const aantalOvernachtingen =
    v.aantal_overnachtingen !== undefined && v.aantal_overnachtingen !== '' ? Number(v.aantal_overnachtingen) : geschatteOvernachtingen;
  const vergoedingPerOvernachting = Number(v.vergoeding_per_overnachting) || 0;
  const overnachtingToeslag = round2(aantalOvernachtingen * vergoedingPerOvernachting);

  const totaleKostprijs = round2(basisKosten + tolkosten + adrToeslag + koelToeslag + wachttijdToeslag + overnachtingToeslag);
  const margePercentage = Number(v.marge_percentage) || 0;
  const voorgesteldeKlantprijs = round2(totaleKostprijs * (1 + margePercentage / 100));

  const geschatteReisduurUren = Math.round((rijtijdUren + aantalPauzes * 0.75 + geschatteOvernachtingen * 11) * 10) / 10;

  return {
    totaalKm: round2(totaalKm),
    basisKosten: round2(basisKosten),
    tolkosten: round2(tolkosten),
    tolOmschrijvingen,
    adr,
    adrPercentage,
    adrToeslag,
    koel,
    koelPercentage,
    koelToeslag,
    wachttijdUren,
    wachttijdTarief,
    wachttijdToeslag,
    gemiddeldeSnelheid,
    rijtijdUren: round2(rijtijdUren),
    aantalPauzes,
    rijdagen,
    aantalOvernachtingen,
    vergoedingPerOvernachting,
    overnachtingToeslag,
    geschatteReisduurUren,
    totaleKostprijs,
    margePercentage,
    voorgesteldeKlantprijs,
  };
}

// Slaat de route/prijsvelden van een rit op (afstand, tol-selectie, berekende
// kostprijs en klantprijs). Wordt na het aanmaken/bewerken van een rit aangeroepen.
function slaRitPrijsOp(ritId, v) {
  const afstandKm = v.afstand_km !== undefined && v.afstand_km !== '' ? Number(v.afstand_km) : null;
  const klantprijs = v.klantprijs !== undefined && v.klantprijs !== '' ? Number(v.klantprijs) : null;
  const tolIds = alleWaarden(v, 'tol_ids');
  const tolkosten = verwerkTolSelectie(ritId, tolIds);
  const voertuigId = v.voertuig_id || null;
  const kostprijs = berekenKostprijs({ afstandKm, voertuigId, tolkosten });
  db.prepare('UPDATE ritten SET afstand_km = ?, tolkosten = ?, kostprijs = ?, klantprijs = ? WHERE id = ?').run(
    afstandKm,
    tolkosten,
    kostprijs,
    klantprijs,
    ritId
  );
}

function haalRittenVoorChauffeur(chauffeurId) {
  return db
    .prepare(
      `SELECT r.*, k.naam AS klant_naam, v.kenteken AS kenteken, v.omschrijving AS voertuig_omschrijving
       FROM ritten r
       LEFT JOIN klanten k ON k.id = r.klant_id
       LEFT JOIN voertuigen v ON v.id = r.voertuig_id
       WHERE r.chauffeur_id = ? AND r.status IN ('gepland', 'onderweg')
       ORDER BY r.datum, r.aangemaakt_op`
    )
    .all(chauffeurId);
}

// ---- Stops van een rit ----
// Een rit heeft stops (laden/lossen/overig). Ritten van vóór deze uitbreiding
// hebben er nog geen: dan tonen we het ophaal- en afleveradres als stop 1 en 2
// ("virtueel"); bij het starten van de rit worden die echte stops.
function haalRitStops(rit) {
  const stops = db.prepare('SELECT * FROM rit_stops WHERE rit_id = ? ORDER BY volgorde, rowid').all(rit.id);
  if (stops.length) return stops;
  return [
    { id: null, type: 'laden', naam: null, adres: rit.ophaal_adres, datum: rit.datum, status: rit.status === 'afgerond' ? 'afgerond' : 'open', virtueel: true },
    { id: null, type: 'lossen', naam: null, adres: rit.aflever_adres, datum: rit.datum, status: rit.status === 'afgerond' ? 'afgerond' : 'open', virtueel: true },
  ].filter((x) => x.adres);
}

function maakStopsEchtIndienNodig(rit) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM rit_stops WHERE rit_id = ?').get(rit.id).n;
  if (n) return;
  const ins = db.prepare('INSERT INTO rit_stops (id, rit_id, volgorde, type, adres, datum) VALUES (?, ?, ?, ?, ?, ?)');
  if (rit.ophaal_adres) ins.run(nieuweId(), rit.id, 0, 'laden', rit.ophaal_adres, rit.datum);
  if (rit.aflever_adres) ins.run(nieuweId(), rit.id, 1, 'lossen', rit.aflever_adres, rit.datum);
}

// Stops uit het ritformulier (herhaalde velden stop_*), in volgorde.
function verzamelRitStops(v) {
  const alle = (veld) => (v._raw ? v._raw.getAll(veld) : []);
  const ids = alle('stop_id');
  const types = alle('stop_type');
  const namen = alle('stop_naam');
  const adressen = alle('stop_adres');
  const datums = alle('stop_datum');
  const vans = alle('stop_van');
  const tots = alle('stop_tot');
  const opm = alle('stop_opmerking');
  const stops = [];
  adressen.forEach((adres, i) => {
    if (!String(adres || '').trim()) return;
    stops.push({
      id: ids[i] || null,
      type: ['laden', 'lossen', 'lossenladen', 'overig'].includes(types[i]) ? types[i] : 'overig',
      naam: (namen[i] || '').trim() || null,
      adres: adres.trim(),
      datum: datums[i] || null,
      tijd_van: vans[i] || null,
      tijd_tot: tots[i] || null,
      opmerking: (opm[i] || '').trim() || null,
    });
  });
  return stops;
}

function slaRitStopsOp(ritId, stops) {
  const bestaand = Object.fromEntries(db.prepare('SELECT * FROM rit_stops WHERE rit_id = ?').all(ritId).map((r) => [r.id, r]));
  const bewaardeIds = new Set();
  stops.forEach((st, i) => {
    if (st.id && bestaand[st.id]) {
      bewaardeIds.add(st.id);
      db.prepare('UPDATE rit_stops SET volgorde=?, type=?, naam=?, adres=?, datum=?, tijd_van=?, tijd_tot=?, opmerking=? WHERE id=?').run(
        i, st.type, st.naam, st.adres, st.datum, st.tijd_van, st.tijd_tot, st.opmerking, st.id
      );
    } else {
      db.prepare(
        'INSERT INTO rit_stops (id, rit_id, volgorde, type, naam, adres, datum, tijd_van, tijd_tot, opmerking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(nieuweId(), ritId, i, st.type, st.naam, st.adres, st.datum, st.tijd_van, st.tijd_tot, st.opmerking);
    }
  });
  for (const id of Object.keys(bestaand)) if (!bewaardeIds.has(id)) db.prepare('DELETE FROM rit_stops WHERE id = ?').run(id);
}

// ---- Dagregistratie (werkdagen/dagregels) & taakafhandeling voor chauffeurs ----
function vandaagIso() {
  return huidigeDatum();
}

function haalWerkdagVanVandaag(chauffeurId) {
  // Een rit die na middernacht doorloopt, hoort nog bij de dag van gisteren:
  // zolang daar een deel open staat, is dat de lopende dag.
  // V42: ook een dag van eerder die nog een open deel heeft (vergeten te
  // stoppen), zodat de chauffeur dat ziet en kan stoppen - en niet ongemerkt
  // op een tweede rit begint.
  const doorlopend = db
    .prepare(
      `SELECT w.* FROM werkdagen w WHERE w.chauffeur_id = ? AND w.datum < ?
       AND EXISTS (SELECT 1 FROM opdrachten o WHERE o.werkdag_id = w.id AND o.status = 'bezig') ORDER BY w.datum DESC, w.aangemaakt_op DESC LIMIT 1`
    )
    .get(chauffeurId, vandaagIso());
  if (doorlopend) return doorlopend;
  return db
    .prepare('SELECT * FROM werkdagen WHERE chauffeur_id = ? AND datum = ? ORDER BY aangemaakt_op DESC LIMIT 1')
    .get(chauffeurId, vandaagIso());
}

// Laatst bekende plaats van de chauffeur: de eindplaats van zijn laatst
// afgesloten opdracht - gebruikt om het beginplaats-veld bij "Nieuwe dag
// beginnen" alvast in te vullen (blijft altijd aanpasbaar).
function haalLaatsteEindplaats(chauffeurId) {
  const rij = db
    .prepare(
      `SELECT o.eind_plaats FROM opdrachten o
       JOIN werkdagen w ON w.id = o.werkdag_id
       WHERE w.chauffeur_id = ? AND o.eind_plaats IS NOT NULL AND o.eind_plaats != ''
       ORDER BY w.datum DESC, o.aangemaakt_op DESC LIMIT 1`
    )
    .get(chauffeurId);
  return rij ? rij.eind_plaats : null;
}

function haalWerkdagMetKlant(werkdagId) {
  return db
    .prepare(
      `SELECT w.*, k.naam AS klant_naam, t.naam AS tarief_naam
       FROM werkdagen w
       LEFT JOIN klanten k ON k.id = w.klant_id
       LEFT JOIN tariefafspraken t ON t.id = w.tariefafspraak_id
       WHERE w.id = ?`
    )
    .get(werkdagId);
}

// ---- Opdrachten: een werkdag kan uit meerdere opdrachtgever-segmenten
// bestaan (bijv. 's ochtends klant A, 's middags klant B). Elke opdracht
// heeft zijn eigen begin/eind (tijd, plaats, km) en eigen stops. ----
function haalOpdrachten(werkdagId) {
  return db
    .prepare(
      `SELECT o.*, COALESCE(k.naam, CASE WHEN r.prijs_type = 'groupage' THEN 'Groupage: ' || (SELECT group_concat(naam, ', ') FROM (SELECT DISTINCT kz.naam FROM rit_zendingen z JOIN klanten kz ON kz.id = z.klant_id WHERE z.rit_id = o.rit_id ORDER BY z.volgorde)) END) AS klant_naam, t.naam AS tarief_naam, r.ritnummer AS rit_nummer, r.naam AS rit_naam,
              CASE WHEN r.prijs_type = 'regie' AND r.regie_soort = 'pallet' THEN 1 ELSE 0 END AS rit_per_pallet, r.aantal_pallets AS rit_pallets
       FROM opdrachten o
       LEFT JOIN klanten k ON k.id = o.klant_id
       LEFT JOIN tariefafspraken t ON t.id = o.tariefafspraak_id
       LEFT JOIN ritten r ON r.id = o.rit_id
       WHERE o.werkdag_id = ?
       ORDER BY o.volgorde, o.aangemaakt_op`
    )
    .all(werkdagId);
}

// De momenteel "lopende" opdracht van een werkdag (nog niet afgesloten) -
// tijdens een live dag kan er hooguit één tegelijk open staan.
function haalOpenOpdracht(werkdagId) {
  return db
    .prepare(`SELECT * FROM opdrachten WHERE werkdag_id = ? AND status = 'bezig' ORDER BY aangemaakt_op DESC LIMIT 1`)
    .get(werkdagId);
}

function haalDagregelsVoorOpdracht(opdrachtId) {
  return db.prepare('SELECT * FROM dagregels WHERE opdracht_id = ? ORDER BY volgorde, aangemaakt_op').all(opdrachtId);
}

function haalOpenDagregel(opdrachtId) {
  return db
    .prepare('SELECT * FROM dagregels WHERE opdracht_id = ? AND tijd_vertrek IS NULL ORDER BY aangemaakt_op DESC LIMIT 1')
    .get(opdrachtId);
}

// Alle opdrachten van een werkdag, elk met hun eigen stops en totalen erbij
// (gebruikt voor weergave: live blok, dag-detail, correctieformulier).
function haalOpdrachtenMetDetails(werkdagId) {
  const wd = db.prepare('SELECT datum FROM werkdagen WHERE id = ?').get(werkdagId);
  return haalOpdrachten(werkdagId).map((o0) => {
    const o = { ...o0, werkdag_datum: wd ? wd.datum : null };
    const dagregels = haalDagregelsVoorOpdracht(o.id);
    return { ...o, dagregels, totalen: berekenOpdrachtTotalen(o, dagregels) };
  });
}

// Een stop telt als pauze als de vrij ingevulde activiteit dat woord bevat
// (hoofdletterongevoelig) - zo blijft de urenberekening werken nu activiteit
// een vrij tekstveld is in plaats van een apart aan-/uit-vinkje.
function isPauzeActiviteit(activiteit) {
  return (activiteit || '').trim().toLowerCase() === 'pauze';
}
// Boot- of treinovertocht (V117): een overtocht van 2 uur of langer telt als rust
// (niet als gewerkte tijd, niet op de factuur); korter dan 2 uur telt gewoon mee.
// Instelbaar onder Beheer → Instellingen (minuten, standaard 120). Kort bewaard i.v.m. de vele berekeningen.
let overtochtGrensCache = { waarde: 120, tot: 0 };
function overtochtRustVanaf() {
  if (Date.now() > overtochtGrensCache.tot) {
    const w = parseInt(appInstelling('overtocht_rust_vanaf', '120'), 10);
    overtochtGrensCache = { waarde: Number.isFinite(w) && w >= 0 ? w : 120, tot: Date.now() + 5000 };
  }
  return overtochtGrensCache.waarde;
}
// Alle ritten die nog niet gefactureerd zijn opnieuw doorrekenen (na wijzigen van de overtocht-grens).
function herberekenOpenRitten() {
  overtochtGrensCache.tot = 0;
  for (const r of db.prepare("SELECT id FROM ritten WHERE soort = 'registratie' AND factuur_id IS NULL").all()) herberekenRit(r.id);
}
function isOvertochtActiviteit(activiteit) {
  const a = (activiteit || '').toLowerCase();
  return /boot|veer|ferry|trein|tunnel|shuttle/.test(a);
}
// Een overtocht die over middernacht is gesplitst: de duur van het deel op de dag ervoor/erna.
function overtochtBuurDeel(opdracht, d, richting) {
  const wd = opdracht.werkdag_id ? db.prepare('SELECT chauffeur_id, datum FROM werkdagen WHERE id = ?').get(opdracht.werkdag_id) : null;
  if (!wd) return 0;
  const r = db
    .prepare(
      `SELECT dr.* FROM dagregels dr JOIN opdrachten o ON o.id = dr.opdracht_id JOIN werkdagen w ON w.id = o.werkdag_id
       WHERE w.chauffeur_id = ? AND w.datum = ? AND COALESCE(dr.activiteit, '') = ? AND COALESCE(dr.plaats, '') = ?
         AND ${richting > 0 ? "o.start_tijd = '00:00'" : "o.eind_tijd = '00:00'"}
       ORDER BY dr.volgorde ${richting > 0 ? 'ASC' : 'DESC'} LIMIT 1`
    )
    .get(wd.chauffeur_id, addDagen(wd.datum, richting), d.activiteit || '', d.plaats || '');
  if (!r || !r.tijd_aankomst || !r.tijd_vertrek) return 0;
  const a = tijdNaarMinuten(r.tijd_aankomst);
  let v = tijdNaarMinuten(r.tijd_vertrek) + 1440 * ((Number(r.dag_vertrek) || 0) - (Number(r.dag) || 0));
  if (a == null || v == null) return 0;
  if (v < a) v += 1440;
  return v - a;
}

// Totalen voor één opdracht: kilometers, totale diensttijd (start- tot
// eindtijd, of tot nu als de opdracht nog bezig is) en netto gewerkte tijd
// (diensttijd min alle stops met activiteit "pauze").
// ---- Over middernacht splitsen (V47) ----
// Een afgerond deel dat over middernacht loopt wordt opgesplitst: tot 00:00
// op de eigen dag, en vanaf 00:00 een nieuw deel (zelfde rit/klant) op de
// werkdag van de volgende dag (die wordt zo nodig aangemaakt). Stops na
// middernacht gaan mee; een stop die over middernacht loopt wordt gesplitst.
// De km-stand om middernacht = de laatst bekende stand vóór middernacht.
function splitsOverMiddernacht(opdrachtId) {
  const o = db.prepare('SELECT o.*, w.chauffeur_id, w.datum, w.status AS werkdag_status FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.id = ?').get(opdrachtId);
  if (!o || o.status !== 'afgerond' || !o.start_tijd || !o.eind_tijd || o.factuur_id || o.gefactureerd) return 0;
  if (o.kostenplaats === 'klant' || o.kostenplaats === 'intern') return 0; // eenvoudige uren (V61) blijven één regel
  if (dagOpFactuur(o.werkdag_id)) return 0;
  const regels = haalDagregelsVoorOpdracht(o.id);
  const tl = opdrachtTijdlijn(o, regels);
  if (tl.start == null || tl.eind == null || tl.eind <= 1440 || tl.start >= 1440) return 0;
  const hhmm = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const grens = 1440;
  // Km en plaats om middernacht: laatste bekende vóór de grens.
  let kmGrens = o.start_km;
  let plaatsGrens = o.start_plaats;
  regels.forEach((d, i) => {
    const t = tl.stops[i];
    if (t && (t.aankomst ?? t.vertrek) != null && (t.aankomst ?? t.vertrek) < grens) {
      if (d.km_stand != null) kmGrens = d.km_stand;
      if (d.plaats) plaatsGrens = d.plaats;
    }
  });
  const volgendeDatum = addDagen(o.datum, 1);
  let wd = db.prepare('SELECT * FROM werkdagen WHERE chauffeur_id = ? AND datum = ? ORDER BY aangemaakt_op LIMIT 1').get(o.chauffeur_id, volgendeDatum);
  if (!wd) {
    const id = nieuweId();
    db.prepare("INSERT INTO werkdagen (id, chauffeur_id, datum, start_tijd, eind_tijd, status) VALUES (?, ?, ?, '00:00', ?, ?)").run(
      id, o.chauffeur_id, volgendeDatum, o.eind_tijd, 'afgerond'
    );
    wd = db.prepare('SELECT * FROM werkdagen WHERE id = ?').get(id);
  } else if (!wd.start_tijd || wd.start_tijd > '00:00') db.prepare("UPDATE werkdagen SET start_tijd = '00:00' WHERE id = ?").run(wd.id);
  const nieuwId = nieuweId();
  db.prepare(
    `INSERT INTO opdrachten (id, werkdag_id, volgorde, klant_id, tariefafspraak_id, start_tijd, start_plaats, start_km, eind_tijd, eind_plaats, eind_km, status, rit_id, factuur_status, eind_dag, eind_tv, kostenplaats)
     VALUES (?, ?, 0, ?, ?, '00:00', ?, ?, ?, ?, ?, 'afgerond', ?, ?, ?, ?, ?)`
  ).run(nieuwId, wd.id, o.klant_id, o.tariefafspraak_id, plaatsGrens, kmGrens, o.eind_tijd, o.eind_plaats, o.eind_km, o.rit_id, o.factuur_status || 'open', tl.eindDag > 1 ? tl.eindDag - 1 : 0, o.eind_tv ?? null, o.kostenplaats ?? null);
  // Stops verdelen.
  regels.forEach((d, i) => {
    const t = tl.stops[i] || {};
    const a = t.aankomst;
    const v = t.vertrek;
    const begin = a ?? v;
    if (begin == null) return;
    if (begin >= grens) {
      db.prepare('UPDATE dagregels SET opdracht_id = ?, werkdag_id = ?, dag = ?, dag_vertrek = ? WHERE id = ?').run(nieuwId, wd.id, (t.dag ?? Math.floor(begin / 1440)) - 1 || null, v != null ? (t.dagVertrek ?? Math.floor(v / 1440)) - 1 : null, d.id);
    } else if (v != null && v > grens) {
      // Stop loopt over middernacht: tot 00:00 hier, vanaf 00:00 in het nieuwe deel.
      // Nederlandse middernacht in de klok van deze stop (V73): Engeland = 23:00.
      const tvS = Number(d.tv) || 0;
      const grensLokaal = grens + tvS;
      db.prepare('UPDATE dagregels SET tijd_vertrek = ?, dag_vertrek = ? WHERE id = ?').run(hhmm(grensLokaal), Math.floor(grensLokaal / 1440), d.id);
      db.prepare(
        `INSERT INTO dagregels (id, werkdag_id, opdracht_id, volgorde, plaats, activiteit, tijd_aankomst, tijd_vertrek, km_stand, dag, dag_vertrek, tv)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(nieuweId(), wd.id, nieuwId, d.plaats, d.activiteit, hhmm(grensLokaal), hhmm(v + tvS), d.km_stand, Math.max(0, Math.floor((v + tvS) / 1440) - 1), tvS || null);
      // (dag_vertrek van de nieuwe regel: afgeleid; meer dan één nacht pakt de volgende splitsing op)
    }
  });
  // Volgorde van de stops in het nieuwe deel netjes maken.
  db.prepare('SELECT id FROM dagregels WHERE opdracht_id = ? ORDER BY volgorde, tijd_aankomst').all(nieuwId).forEach((r, i) => db.prepare('UPDATE dagregels SET volgorde = ? WHERE id = ?').run(i + 1, r.id));
  // Oorspronkelijk deel eindigt om 00:00.
  db.prepare("UPDATE opdrachten SET eind_tijd = '00:00', eind_dag = 1, eind_tv = NULL, eind_plaats = ?, eind_km = ? WHERE id = ?").run(plaatsGrens, kmGrens, o.id);
  db.prepare("UPDATE werkdagen SET eind_tijd = '00:00' WHERE id = ? AND (eind_tijd IS NULL OR eind_tijd < start_tijd OR status = 'afgerond')").run(o.werkdag_id);
  if (wd.eind_tijd == null || wd.eind_tijd < o.eind_tijd) db.prepare('UPDATE werkdagen SET eind_tijd = ? WHERE id = ?').run(o.eind_tijd, wd.id);
  if (o.rit_id) herberekenRit(o.rit_id);
  // Meer dan één nacht: het nieuwe deel zelf ook weer splitsen.
  return 1 + splitsOverMiddernacht(nieuwId);
}
function splitsWerkdagOverMiddernacht(werkdagId) {
  for (const r of db.prepare("SELECT id FROM opdrachten WHERE werkdag_id = ? AND status = 'afgerond'").all(werkdagId)) splitsOverMiddernacht(r.id);
}

function berekenOpdrachtTotalen(opdracht, dagregels) {
  const kmTotaal =
    opdracht && opdracht.start_km != null && opdracht.eind_km != null ? Math.max(0, opdracht.eind_km - opdracht.start_km) : null;
  let diensttijdMinuten = 0;
  if (opdracht && opdracht.start_tijd) {
    if (opdracht.eind_tijd) {
      const tl = opdrachtTijdlijn(opdracht, dagregels);
      diensttijdMinuten = tl.start != null && tl.eind != null ? Math.max(0, tl.eind - tl.start) : minutenTussen(opdracht.start_tijd, opdracht.eind_tijd);
    } else {
      // Loopt nog: ook dagen meetellen als de dag al eerder begon (V56).
      const dagen = opdracht.werkdag_datum ? Math.max(0, Math.round((new Date(`${vandaagIso()}T12:00:00Z`) - new Date(`${opdracht.werkdag_datum}T12:00:00Z`)) / 86400000)) : 0;
      const nu = tijdNaarMinuten(huidigeTijd());
      const st0 = tijdNaarMinuten(opdracht.start_tijd);
      const st = st0 == null ? null : st0 - (Number(opdracht.start_tv) || 0);
      diensttijdMinuten = nu != null && st != null ? Math.max(0, dagen > 0 ? dagen * 1440 + nu - st : (((nu - st) % 1440) + 1440) % 1440) : 0;
    }
  }
  let pauzeMinuten = 0;
  let overtochtMinuten = 0;
  const tlP = opdracht && opdracht.start_tijd ? opdrachtTijdlijn(opdracht, dagregels) : null;
  const stopDuur = (d, i) => {
    const t = tlP && tlP.stops[i];
    // Met datums (V55): vertrek − aankomst op de tijdlijn; anders zoals vroeger.
    if (d.tijd_vertrek && t && t.aankomst != null && t.vertrek != null && t.vertrek >= t.aankomst) return t.vertrek - t.aankomst;
    if (d.tijd_vertrek) return minutenTussen(d.tijd_aankomst, d.tijd_vertrek);
    return minutenTussen(d.tijd_aankomst, lokaleTijd(Number(d.tv) || 0)); // loopt nog (lokale klok)
  };
  dagregels.forEach((d, i) => {
    if (!d.tijd_aankomst) return;
    if (isPauzeActiviteit(d.activiteit)) pauzeMinuten += stopDuur(d, i);
    else if (isOvertochtActiviteit(d.activiteit)) {
      const deel = stopDuur(d, i);
      // Hele overtocht bepalen (ook het deel vóór/na middernacht op een andere dag).
      let heel = deel;
      const t = tlP && tlP.stops[i];
      if (t && tlP && opdracht.start_tijd === '00:00' && (t.aankomst ?? t.vertrek) === tlP.start) heel += overtochtBuurDeel(opdracht, d, -1);
      if (t && tlP && opdracht.eind_tijd === '00:00' && Number(opdracht.eind_dag) > 0 && t.vertrek != null && t.vertrek === tlP.eind) heel += overtochtBuurDeel(opdracht, d, 1);
      if (heel >= overtochtRustVanaf()) overtochtMinuten += deel;
    }
  });
  // Klant/intern-uren (V61): pauze als vast aantal minuten.
  if (opdracht && Number(opdracht.pauze_minuten) > 0) pauzeMinuten += Number(opdracht.pauze_minuten);
  overtochtMinuten = Math.min(overtochtMinuten, Math.max(0, diensttijdMinuten - pauzeMinuten));
  const nettoMinuten = Math.max(0, diensttijdMinuten - pauzeMinuten - overtochtMinuten);
  return { kmTotaal, diensttijdMinuten, nettoMinuten, pauzeMinuten, overtochtMinuten };
}

// ---- Facturatie: gegevens van één opdracht (uren/km/tarief) voor de factuur ----
function opdrachtFactuurInfo(opdrachtId) {
  const o = db
    .prepare(
      `SELECT o.*, w.datum, w.chauffeur_id, g.naam AS chauffeur_naam, k.naam AS klant_naam,
              t.naam AS t_naam, t.type AS t_type, t.tarief_vast, t.tarief_per_uur, t.tarief_per_km, t.tarief_per_pallet
       FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id
       LEFT JOIN gebruikers g ON g.id = w.chauffeur_id
       LEFT JOIN klanten k ON k.id = o.klant_id
       LEFT JOIN tariefafspraken t ON t.id = o.tariefafspraak_id
       WHERE o.id = ?`
    )
    .get(opdrachtId);
  if (!o) return null;
  const tot = berekenOpdrachtTotalen(o, haalDagregelsVoorOpdracht(o.id));
  let pallets = 0;
  if (o.route_id) {
    const som = db.prepare('SELECT COALESCE(SUM(aantal_pallets), 0) AS p, COALESCE(SUM(aantal_colli), 0) AS c FROM taken WHERE route_id = ?').get(o.route_id);
    pallets = som.p || som.c || 0;
  }
  return {
    id: o.id,
    datum: o.datum,
    klant_id: o.klant_id,
    klant_naam: o.klant_naam,
    chauffeur_naam: o.chauffeur_naam,
    omschrijving: o.omschrijving || '',
    start_tijd: o.start_tijd,
    eind_tijd: o.eind_tijd,
    eind_dag: o.eind_dag,
    pauze: tot.pauzeMinuten || 0,
    overtocht: tot.overtochtMinuten || 0,
    start_plaats: o.start_plaats,
    eind_plaats: o.eind_plaats,
    uren: tot.nettoMinuten / 60,
    km: tot.kmTotaal || 0,
    pallets,
    tolkosten: Number(o.tolkosten) || 0,
    tarief: o.t_type
      ? { naam: o.t_naam, type: o.t_type, tarief_vast: o.tarief_vast, tarief_per_uur: o.tarief_per_uur, tarief_per_km: o.tarief_per_km, tarief_per_pallet: o.tarief_per_pallet }
      : null,
  };
}
// Staat (een deel van) deze werkdag al op een factuur? Dan niet meer wijzigen.
// Ook als de rit waar een deel van de dag bij hoort al gefactureerd is.
function dagOpFactuur(werkdagId) {
  return !!db
    .prepare(
      `SELECT 1 FROM opdrachten o LEFT JOIN ritten r ON r.id = o.rit_id
       WHERE o.werkdag_id = ? AND (o.factuur_id IS NOT NULL OR r.factuur_id IS NOT NULL) LIMIT 1`
    )
    .get(werkdagId);
}

// ---- Kostenplaats van een urenregel (V58) ----
// Waarde uit een keuzelijst: 'r:<ritId>' (rit), 'k:<klantId>' (klant), 'i' (intern) of '' (niets).
// Intern = niet facturabel: factuur_status 'intern', zodat geen enkele factuurlijst hem oppakt.
function leesKostenplaatsWaarde(waarde) {
  const w = String(waarde || '');
  if (w === 'i') return { kostenplaats: 'intern', rit_id: null, klant_id: null };
  if (w.startsWith('r:')) return { kostenplaats: 'rit', rit_id: w.slice(2) || null, klant_id: undefined };
  if (w.startsWith('k:')) return { kostenplaats: 'klant', rit_id: null, klant_id: w.slice(2) || null };
  return { kostenplaats: null, rit_id: null, klant_id: undefined };
}
function zetKostenplaatsStatus(opdrachtId, kostenplaats) {
  if (kostenplaats === 'intern') db.prepare("UPDATE opdrachten SET factuur_status = 'intern', gefactureerd = 0 WHERE id = ? AND factuur_id IS NULL").run(opdrachtId);
  else db.prepare("UPDATE opdrachten SET factuur_status = 'open' WHERE id = ? AND factuur_status = 'intern'").run(opdrachtId);
}
// Wijzigt rit/klant/intern van één urenregel. Geeft { fout } of { oudRit, nieuwRit, label }.
function wijzigKostenplaats(opdrachtId, waarde, { omschrijving } = {}) {
  const o = db.prepare('SELECT * FROM opdrachten WHERE id = ?').get(opdrachtId);
  if (!o) return { fout: 'regel' };
  if (o.factuur_id || dagOpFactuur(o.werkdag_id)) return { fout: 'factuur' };
  const kp = leesKostenplaatsWaarde(waarde);
  let rit = null;
  let klant = null;
  if (kp.kostenplaats === 'rit') {
    rit = kp.rit_id ? db.prepare("SELECT * FROM ritten WHERE id = ? AND status != 'geannuleerd'").get(kp.rit_id) : null;
    if (!rit) return { fout: 'rit' };
    if (rit.factuur_id && rit.id !== o.rit_id) return { fout: 'ritfactuur' };
  }
  if (kp.kostenplaats === 'klant') {
    klant = kp.klant_id ? db.prepare('SELECT * FROM klanten WHERE id = ?').get(kp.klant_id) : null;
    if (!klant) return { fout: 'klant' };
  }
  const oudRit = o.rit_id;
  if (oudRit && oudRit !== (rit ? rit.id : null)) {
    const oud = db.prepare('SELECT factuur_id FROM ritten WHERE id = ?').get(oudRit);
    if (oud && oud.factuur_id) return { fout: 'ritfactuur' };
  }
  const klantId = rit ? rit.klant_id || null : klant ? klant.id : kp.kostenplaats === 'intern' ? null : o.klant_id;
  const tariefNieuw = kp.kostenplaats === 'klant' ? geldigTariefVoorKlant(o.tariefafspraak_id, klantId) || bepaalAutomatischeTariefafspraak(klantId) : null;
  db.prepare('UPDATE opdrachten SET tariefafspraak_id = ? WHERE id = ?').run(tariefNieuw, o.id);
  db.prepare('UPDATE opdrachten SET kostenplaats = ?, rit_id = ?, klant_id = ?, omschrijving = COALESCE(?, omschrijving) WHERE id = ?').run(
    kp.kostenplaats,
    rit ? rit.id : null,
    klantId,
    omschrijving === undefined ? null : String(omschrijving).trim().slice(0, 200) || null,
    o.id
  );
  zetKostenplaatsStatus(o.id, kp.kostenplaats);
  if (oudRit) herberekenRit(oudRit);
  if (rit) herberekenRit(rit.id);
  return { oudRit, nieuwRit: rit ? rit.id : null, label: rit ? `rit ${rit.ritnummer}` : klant ? `klant ${klant.naam}` : kp.kostenplaats === 'intern' ? 'intern' : 'geen' };
}

// ---- Eenvoudige uren op klant of intern (V61) ----
// Eén regel met van/tot/pauze; tot vóór van = over middernacht (eind_dag 1).
function boekEenvoudigeUren(chauffeurId, v, { kantoor = false } = {}) {
  const kostenplaats = v.kostenplaats === 'intern' ? 'intern' : 'klant';
  const klant = kostenplaats === 'klant' ? db.prepare('SELECT * FROM klanten WHERE id = ?').get(String(v.klant_id || '')) : null;
  if (kostenplaats === 'klant' && !klant) return { fout: 'klant' };
  const datum = /^\d{4}-\d{2}-\d{2}$/.test(v.datum || '') ? v.datum : vandaagIso();
  if (!kantoor && !chauffeurMagDatumInvoeren(datum)) return { fout: 'datum' };
  const van = /^\d{2}:\d{2}$/.test(v.van_tijd || '') ? v.van_tijd : null;
  const tot = /^\d{2}:\d{2}$/.test(v.tot_tijd || '') ? v.tot_tijd : null;
  if (!van || !tot || van === tot) return { fout: 'tijden' };
  const s = tijdNaarMinuten(van);
  const eindDag = tot < van ? 1 : 0;
  const e = tijdNaarMinuten(tot) + eindDag * 1440;
  const pauze = Math.max(0, Math.min(1440, Math.round(Number(String(v.pauze || '0').replace(',', '.')) || 0)));
  if (pauze >= e - s) return { fout: 'pauze' };
  const omschrijving = String(v.omschrijving || '').trim().slice(0, 200);
  if (!omschrijving) return { fout: 'omschrijving' };
  const opmerking = String(v.opmerking || '').trim().slice(0, 500) || null;
  let werkdag = db.prepare('SELECT * FROM werkdagen WHERE chauffeur_id = ? AND datum = ? ORDER BY start_tijd LIMIT 1').get(chauffeurId, datum);
  if (werkdag && dagOpFactuur(werkdag.id) && !kantoor) return { fout: 'vergrendeld' };
  // Geen overlap met ritten of andere uren op deze dag.
  if (werkdag) {
    const nu = datum === vandaagIso() ? tijdNaarMinuten(huidigeTijd()) : 1440;
    for (const o of haalOpdrachtenMetDetails(werkdag.id)) {
      const tl = o.start_tijd ? opdrachtTijdlijn(o, o.dagregels || []) : null;
      if (!tl || tl.start == null) continue;
      const eind = tl.eind != null ? tl.eind : Math.max(nu, tl.start);
      if (s < eind && tl.start < e) return { fout: 'overlap' };
    }
  }
  if (!werkdag) {
    const id = nieuweId();
    db.prepare("INSERT INTO werkdagen (id, chauffeur_id, datum, start_tijd, eind_tijd, status, klant_id) VALUES (?, ?, ?, ?, ?, 'afgerond', ?)").run(id, chauffeurId, datum, van, tot, klant ? klant.id : null);
    werkdag = { id };
  } else {
    db.prepare(
      "UPDATE werkdagen SET start_tijd = CASE WHEN start_tijd IS NULL OR start_tijd > ? THEN ? ELSE start_tijd END, eind_tijd = CASE WHEN status = 'afgerond' AND ? = 0 AND (eind_tijd IS NULL OR eind_tijd < ?) THEN ? ELSE eind_tijd END WHERE id = ?"
    ).run(van, van, eindDag, tot, tot, werkdag.id);
  }
  // Tarief (V68): gekozen tariefafspraak van deze klant; anders automatisch.
  // Het tarief kiest kantoor (V71); personeel niet. Eén tarief "Uren op klant" = automatisch.
  const tariefId = klant ? (kantoor ? geldigTariefVoorKlant(String(v.tariefafspraak_id || ''), klant.id) : null) || bepaalAutomatischeTariefafspraak(klant.id) : null;
  const id = maakOpdrachtAan(werkdag.id, { klant_id: klant ? klant.id : null, tariefafspraak_id: tariefId });
  const tvB = geldigTijdverschil(v.tijdverschil);
  db.prepare("UPDATE opdrachten SET kostenplaats = ?, omschrijving = ?, opmerking = ?, start_tijd = ?, eind_tijd = ?, eind_dag = ?, pauze_minuten = ?, start_km = NULL, status = 'afgerond', start_tv = ?, eind_tv = ? WHERE id = ?").run(
    kostenplaats, omschrijving, opmerking, van, tot, eindDag, pauze || null, tvB || null, tvB || null, id
  );
  zetKostenplaatsStatus(id, kostenplaats);
  herberekenWerkdagTijden(werkdag.id);
  return { werkdagId: werkdag.id, opdrachtId: id, label: `${kostenplaats === 'intern' ? 'Intern' : klant.naam}, ${van}–${tot}: ${omschrijving}` };
}

// ---- Ritregistratie (V14): de delen (opdrachten) die op een rit geregistreerd zijn ----
function ritSegmenten(ritId) {
  return db
    .prepare(
      `SELECT o.*, w.datum, w.chauffeur_id, g.naam AS chauffeur_naam FROM opdrachten o
       JOIN werkdagen w ON w.id = o.werkdag_id LEFT JOIN gebruikers g ON g.id = w.chauffeur_id
       WHERE o.rit_id = ? ORDER BY w.datum, o.start_tijd, o.aangemaakt_op`
    )
    .all(ritId)
    .map((o) => {
      const dagregels = haalDagregelsVoorOpdracht(o.id);
      const t = berekenOpdrachtTotalen(o, dagregels);
      // Uren per gereden dag afgerond op een kwartier (dichtstbijzijnde 15 minuten).
      return { ...o, dagregels, totalen: t, uren: (Math.round((t.nettoMinuten || 0) / 15) * 15) / 60, km: t.kmTotaal || 0 };
    });
}
// Opbrengst (bij regie: uren × uurtarief + km × km-tarief) en kosten opnieuw
// in de rit zetten, zodat dashboard en financieel overzicht kloppen.
function herberekenRit(ritId) {
  const rit = db.prepare("SELECT * FROM ritten WHERE id = ? AND soort = 'registratie'").get(ritId);
  if (!rit) return;
  const kosten = db.prepare('SELECT COALESCE(SUM(bedrag), 0) AS s FROM rit_kosten WHERE rit_id = ?').get(ritId).s;
  // Op een factuur: de opbrengst ligt vast, alleen de kosten (nacalculatie) bijwerken.
  if (rit.factuur_id) {
    db.prepare("UPDATE ritten SET kostprijs = ?, bijgewerkt_op = datetime('now') WHERE id = ?").run(Math.round(kosten * 100) / 100, ritId);
    return;
  }
  // Regie: opbrengst volgens de regiesoort (uur, uur + km, km of pallet).
  const klantprijs = rit.prijs_type === 'regie' || rit.prijs_type === 'groupage' ? ritOpbrengst(rit, ritSegmenten(ritId)).bedrag : rit.klantprijs;
  db.prepare("UPDATE ritten SET klantprijs = ?, kostprijs = ?, bijgewerkt_op = datetime('now') WHERE id = ?").run(klantprijs, Math.round(kosten * 100) / 100, ritId);
}
// Ritten waaraan een deel van een dag gekoppeld kan worden (correctieformulier).
function rittenKeuze() {
  return db
    .prepare(
      `SELECT r.id, r.ritnummer, r.naam, r.status, COALESCE(k.naam, CASE WHEN r.prijs_type = 'groupage' THEN 'Groupage' END) AS klant_naam FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id
       WHERE r.soort = 'registratie' AND r.status != 'geannuleerd' AND r.factuur_id IS NULL
         AND (r.status != 'afgerond' OR r.datum >= date('now', '-60 days'))
       ORDER BY r.ritnummer DESC LIMIT 300`
    )
    .all();
}
function verwijderWerkdag(werkdagId) {
  const ritIds = db.prepare('SELECT DISTINCT rit_id FROM opdrachten WHERE werkdag_id = ? AND rit_id IS NOT NULL').all(werkdagId).map((r) => r.rit_id);
  db.prepare('DELETE FROM werkdagen WHERE id = ?').run(werkdagId);
  for (const id of ritIds) herberekenRit(id);
}
// Ritten die deze chauffeur kan starten of waarop hij verder kan.
// Ritbeheerders (directie) zien alle open ritten, ook die op naam van een
// andere chauffeur staan. Open ritten uit de oude planning (vóór V14) staan er
// ook bij; bij het starten worden ze een geregistreerde rit.
// Wie rijdt er nu op deze rit (een open deel)? { chauffeur_id, naam, werkdag_id, opdracht_id } of null.
function rijdtNuOpRit(ritId) {
  return (
    db
      .prepare(
        `SELECT w.chauffeur_id, g.naam, w.id AS werkdag_id, o.id AS opdracht_id, o.start_tijd, w.datum FROM opdrachten o
         JOIN werkdagen w ON w.id = o.werkdag_id LEFT JOIN gebruikers g ON g.id = w.chauffeur_id
         WHERE o.rit_id = ? AND o.status = 'bezig' ORDER BY w.datum, o.start_tijd LIMIT 1`
      )
      .get(ritId) || null
  );
}

// Van wie is een rit die onderweg is (V42)? De chauffeur op de rit, of anders
// de chauffeur van het laatste deel. Zolang de rit niet is afgerond kan geen
// andere chauffeur hem kiezen (tenzij kantoor hem vrijgeeft).
function ritEigenaar(rit) {
  if (!rit || rit.status !== 'onderweg') return null;
  if (rit.chauffeur_id) return db.prepare('SELECT id, naam FROM gebruikers WHERE id = ?').get(rit.chauffeur_id) || null;
  return (
    db
      .prepare(
        `SELECT g.id, g.naam FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id JOIN gebruikers g ON g.id = w.chauffeur_id
         WHERE o.rit_id = ? ORDER BY w.datum DESC, o.start_tijd DESC LIMIT 1`
      )
      .get(rit.id) || null
  );
}

function startbareRitten(chauffeurId, { alles = false } = {}) {
  return db
    .prepare(
      `SELECT r.*, k.naam AS klant_naam, gc.naam AS chauffeur_naam_kort,
              (SELECT COUNT(*) FROM opdrachten o WHERE o.rit_id = r.id) AS delen,
              (SELECT COUNT(*) FROM rit_documenten d WHERE d.rit_id = r.id) AS documenten,
              (SELECT MAX(w.datum) FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.rit_id = r.id AND w.chauffeur_id = ?) AS mijn_laatste,
              (SELECT g2.naam FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id JOIN gebruikers g2 ON g2.id = w.chauffeur_id
                 WHERE o.rit_id = r.id AND o.status = 'bezig' LIMIT 1) AS rijdt_nu,
              CASE WHEN r.status = 'onderweg' THEN COALESCE(r.chauffeur_id,
                (SELECT w.chauffeur_id FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.rit_id = r.id ORDER BY w.datum DESC, o.start_tijd DESC LIMIT 1)) END AS eigenaar_id
       FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id LEFT JOIN gebruikers gc ON gc.id = r.chauffeur_id
       WHERE r.soort IN ('registratie', 'planning') AND r.status IN ('gepland', 'onderweg') AND r.factuur_id IS NULL
         AND (? = 1 OR r.chauffeur_id IS NULL OR r.chauffeur_id = ?)
       ORDER BY (mijn_laatste IS NULL), mijn_laatste DESC, r.ritnummer DESC`
    )
    .all(chauffeurId, alles ? 1 : 0, chauffeurId)
    .map((r) => {
      // Onderweg met een andere chauffeur: zichtbaar, maar niet te kiezen.
      if (!r.rijdt_nu && r.eigenaar_id && r.eigenaar_id !== chauffeurId) {
        const g = db.prepare('SELECT naam FROM gebruikers WHERE id = ?').get(r.eigenaar_id);
        return { ...r, bezet_door: g ? g.naam : 'een andere chauffeur' };
      }
      return r;
    });
}
function aantalRittenAndereChauffeur(chauffeurId) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM ritten WHERE soort IN ('registratie', 'planning') AND status IN ('gepland', 'onderweg') AND factuur_id IS NULL
       AND chauffeur_id IS NOT NULL AND chauffeur_id != ?`
    )
    .get(chauffeurId).n;
}
function herberekenRittenVanDag(werkdagId) {
  for (const r of db.prepare('SELECT DISTINCT rit_id FROM opdrachten WHERE werkdag_id = ? AND rit_id IS NOT NULL').all(werkdagId)) herberekenRit(r.rit_id);
}

// Totalen voor een hele werkdag: som van alle opdrachten van die dag, plus
// (indien bijgehouden) het brandstofverbruik in km/liter.
function berekenWerkdagTotalen(werkdag, opdrachten) {
  let kmTotaal = null;
  let diensttijdMinuten = 0;
  let nettoMinuten = 0;
  let pauzeMinuten = 0;
  let overtochtMinuten = 0;
  for (const o of opdrachten || []) {
    const t = o.totalen || berekenOpdrachtTotalen(o, o.dagregels || []);
    if (t.kmTotaal != null) kmTotaal = (kmTotaal || 0) + t.kmTotaal;
    diensttijdMinuten += t.diensttijdMinuten;
    nettoMinuten += t.nettoMinuten;
    pauzeMinuten += t.pauzeMinuten;
    overtochtMinuten += t.overtochtMinuten || 0;
  }
  // Delen die elkaar overlappen (klant betaalt tot thuis, V73) niet dubbel tellen.
  const dubbel = dubbeleMinuten(
    (opdrachten || []).map((o) => {
      if (!o.start_tijd) return null;
      const tl = opdrachtTijdlijn(o, o.dagregels || []);
      // Loopt nog: tot nu (start + diensttijd tot nu).
      const t = o.totalen || berekenOpdrachtTotalen(o, o.dagregels || []);
      return [tl.start, tl.eind != null ? tl.eind : tl.start + (t.diensttijdMinuten || 0)];
    })
  );
  if (dubbel) {
    diensttijdMinuten = Math.max(0, diensttijdMinuten - dubbel);
    nettoMinuten = Math.max(0, nettoMinuten - dubbel);
  }
  const literPerKm =
    werkdag && werkdag.liters_verbruikt && kmTotaal != null && kmTotaal > 0
      ? Math.round((kmTotaal / werkdag.liters_verbruikt) * 100) / 100
      : null;
  return { kmTotaal, diensttijdMinuten, nettoMinuten, pauzeMinuten, overtochtMinuten, literPerKm, dubbelMinuten: dubbel };
}

// Werkdagen-historie (voor correcties): alle dagen tot `dagenTerug` dagen
// geleden, exclusief vandaag (dat heeft zijn eigen live blok).
// `behalve`: de lopende dag. Loopt een rit na middernacht door, dan is de dag
// van gisteren nog de lopende dag en mag hij niet óók in de historie staan
// (anders tellen de uren van die nacht dubbel).
function haalWerkdagenHistorie(chauffeurId, dagenTerug, behalve = null) {
  const vandaag = vandaagIso();
  const drempel = addDagen(vandaag, -dagenTerug);
  const werkdagen = db
    .prepare(
      `SELECT w.*, k.naam AS klant_naam FROM werkdagen w LEFT JOIN klanten k ON k.id = w.klant_id
       WHERE w.chauffeur_id = ? AND w.datum < ? AND w.datum >= ? AND w.id != ? ORDER BY w.datum DESC, w.aangemaakt_op DESC`
    )
    .all(chauffeurId, vandaag, drempel, behalve || '');
  return werkdagen.map((w) => {
    const opdrachten = haalOpdrachtenMetDetails(w.id);
    const klantNamen = [...new Set(opdrachten.map((o) => o.klant_naam).filter(Boolean))];
    return { werkdag: { ...w, klant_naam: klantNamen.join(', ') || w.klant_naam }, ...berekenWerkdagTotalen(w, opdrachten) };
  });
}

// ---- Gedeelde mutatie-helpers voor werkdagen/dagregels, gebruikt door zowel
// de chauffeur- als de planner-routes (correcties: "iedereen mag alles
// aanpassen"). ----
function haalWerkdagVoorBewerken(werkdagId, chauffeurIdBeperking) {
  const werkdag = haalWerkdagMetKlant(werkdagId);
  if (!werkdag) return null;
  if (chauffeurIdBeperking && werkdag.chauffeur_id !== chauffeurIdBeperking) return null;
  return werkdag;
}

// Een chauffeur mag zijn eigen dagen corrigeren, maar niet meer als (een deel
// van) de dag al gefactureerd is of langer dan 14 dagen geleden is. De
// planning (module Chauffeurs) kan dat daarna nog wel.
const CHAUFFEUR_CORRECTIE_DAGEN = 14;
function chauffeurMagDagWijzigen(werkdag) {
  if (!werkdag) return false;
  if (werkdag.gefactureerd) return false;
  if (db.prepare('SELECT 1 FROM opdrachten WHERE werkdag_id = ? AND gefactureerd = 1').get(werkdag.id)) return false;
  if (dagOpFactuur(werkdag.id)) return false;
  return String(werkdag.datum) >= correctieGrens();
}
function correctieGrens() {
  const d = new Date(`${vandaagIso()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - CHAUFFEUR_CORRECTIE_DAGEN);
  return d.toISOString().slice(0, 10);
}
function chauffeurMagDatumInvoeren(datum) {
  return !!datum && datum >= correctieGrens() && datum <= vandaagIso();
}
// Iemand mag een ander account alleen beheren (afmelden, deactiveren,
// wijzigen, verwijderen) als die ander nergens meer rechten heeft dan hijzelf.
function magGebruikerBeheren(ik, doel) {
  if (ik.is_beheerder) return true;
  if (!doel || doel.is_beheerder || isAdminEmail(doel.email)) return false;
  const r = laadRechten(doel);
  return Object.entries(r).every(([m, n]) => n <= ((ik.rechten || {})[m] || 0));
}

function haalDagregelVoorBewerken(regelId, chauffeurIdBeperking) {
  const regel = db
    .prepare(
      `SELECT d.*, w.chauffeur_id AS werkdag_chauffeur_id
       FROM dagregels d JOIN werkdagen w ON w.id = d.werkdag_id WHERE d.id = ?`
    )
    .get(regelId);
  if (!regel) return null;
  if (chauffeurIdBeperking && regel.werkdag_chauffeur_id !== chauffeurIdBeperking) return null;
  return regel;
}

function maakDagregelAan(opdrachtId, werkdagId, { plaats, activiteit, tijd_aankomst, tijd_vertrek, km_stand, tv = 0 }) {
  const maxVolgorde = db.prepare('SELECT COALESCE(MAX(volgorde), 0) AS m FROM dagregels WHERE opdracht_id = ?').get(opdrachtId).m;
  const id = nieuweId();
  db.prepare(
    'INSERT INTO dagregels (id, werkdag_id, opdracht_id, volgorde, plaats, activiteit, tijd_aankomst, tijd_vertrek, km_stand, tv) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    id,
    werkdagId,
    opdrachtId,
    maxVolgorde + 1,
    (plaats || '').trim() || null,
    (activiteit || '').trim() || null,
    tijd_aankomst || lokaleTijd(tv),
    (tijd_vertrek || '').trim() || null,
    km_stand != null && km_stand !== '' ? Number(km_stand) : null,
    tv || null
  );
  return id;
}

// Werkt een bestaande stop bij (gebruikt zowel door het onderweg-corrigeren
// van een losse stop als, indirect, door de Vertrek-knop hieronder).
function werkDagregelBij(id, { plaats, activiteit, tijd_aankomst, tijd_vertrek, km_stand }) {
  db.prepare(
    'UPDATE dagregels SET plaats = ?, activiteit = ?, tijd_aankomst = ?, tijd_vertrek = ?, km_stand = ? WHERE id = ?'
  ).run(
    (plaats || '').trim() || null,
    (activiteit || '').trim() || null,
    (tijd_aankomst || '').trim() || null,
    (tijd_vertrek || '').trim() || null,
    km_stand != null && km_stand !== '' ? Number(km_stand) : null,
    id
  );
}

// Maakt een nieuwe opdracht (opdrachtgever-segment) aan binnen een werkdag -
// gebruikt bij "Dag beginnen" (de eerste opdracht) en "+ Opdracht toevoegen".
// Als er geen tariefafspraak is meegegeven (chauffeurs kiezen die zelf niet -
// dat doet alleen de planner) maar de opdrachtgever wél precies één actieve
// tariefafspraak heeft, wordt die automatisch gekoppeld. Zonder dit bleef
// tariefafspraak_id altijd leeg voor door chauffeurs aangemaakte opdrachten,
// waardoor er nooit een bedrag ("te factureren") kon worden berekend, ook al
// waren de uren/km wel correct geregistreerd. Heeft een klant meerdere
// tariefafspraken, dan blijft het aan de planner om de juiste te kiezen (zie
// het aandachtspunt hiervoor op het dashboard).
function bepaalAutomatischeTariefafspraak(klantId) {
  if (!klantId) return null;
  const afspraken = db.prepare("SELECT id FROM tariefafspraken WHERE klant_id = ? AND actief = 1 AND COALESCE(werktype, 'klant') = 'klant'").all(klantId);
  return afspraken.length === 1 ? afspraken[0].id : null;
}

function maakOpdrachtAan(werkdagId, { klant_id, route_id, tariefafspraak_id, start_km, start_plaats }) {
  const maxVolgorde = db.prepare('SELECT COALESCE(MAX(volgorde), 0) AS m FROM opdrachten WHERE werkdag_id = ?').get(werkdagId).m;
  const id = nieuweId();
  const gekozenTariefafspraakId = tariefafspraak_id || bepaalAutomatischeTariefafspraak(klant_id);
  db.prepare(
    `INSERT INTO opdrachten (id, werkdag_id, volgorde, klant_id, route_id, tariefafspraak_id, start_tijd, start_plaats, start_km, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'bezig')`
  ).run(
    id,
    werkdagId,
    maxVolgorde + 1,
    klant_id || null,
    route_id || null,
    gekozenTariefafspraakId || null,
    huidigeTijd(),
    (start_plaats || '').trim() || null,
    start_km != null && start_km !== '' ? Number(start_km) : null
  );
  return id;
}

// ---- "Dag toevoegen"/correctie: het hele dagformulier (per opdracht een
// begin/eind + alle stops) wordt in één keer opgeslagen, in plaats van losse
// verzoekjes per stop - zie de uitleg bij volledigeDagFormHtml. ----
function verzamelStopsUitFormulier(v) {
  const plaatsen = alleWaarden(v, 'stop_plaats');
  const activiteiten = alleWaarden(v, 'stop_activiteit');
  const aankomsten = alleWaarden(v, 'stop_aankomst');
  const vertrekken = alleWaarden(v, 'stop_vertrek');
  const kms = alleWaarden(v, 'stop_km');
  const opdrachtIndexen = alleWaarden(v, 'stop_opdracht_index');
  const dagen = alleWaarden(v, 'stop_dag');
  const dagenVertrek = alleWaarden(v, 'stop_dag_vertrek');
  const tvs = alleWaarden(v, 'stop_tv');
  const aantal = Math.max(plaatsen.length, activiteiten.length, aankomsten.length, vertrekken.length, kms.length);
  const stops = [];
  for (let i = 0; i < aantal; i++) {
    const plaats = (plaatsen[i] || '').trim();
    const activiteit = (activiteiten[i] || '').trim();
    const aankomst = (aankomsten[i] || '').trim();
    const vertrek = (vertrekken[i] || '').trim();
    const km = (kms[i] || '').trim();
    if (!plaats && !activiteit && !aankomst && !vertrek && !km) continue; // lege rij overslaan
    stops.push({
      opdrachtIndex: Number(opdrachtIndexen[i] || 0) || 0,
      plaats: plaats || null,
      activiteit: activiteit || null,
      tijd_aankomst: aankomst || null,
      tijd_vertrek: vertrek || null,
      km_stand: km !== '' ? Number(km) : null,
      dag: dagen[i] !== undefined && dagen[i] !== '' && Number.isInteger(Number(dagen[i])) ? Math.min(6, Math.max(0, Number(dagen[i]))) : null,
      dag_vertrek: dagenVertrek[i] !== undefined && dagenVertrek[i] !== '' && Number.isInteger(Number(dagenVertrek[i])) ? Math.min(6, Math.max(0, Number(dagenVertrek[i]))) : null,
      tv: tvs.length === aankomsten.length ? geldigTijdverschil(tvs[i]) || null : undefined,
    });
  }
  return stops;
}

// Verzamelt alle opdracht-blokken (elk met zijn eigen stops) uit het platte
// correctieformulier: elk opdracht_*-veld is een array (één waarde per
// opdracht-blok, in volgorde), en elke stop draagt via het verborgen veld
// stop_opdracht_index het (0-gebaseerde) blok waar hij bij hoort.
function verzamelOpdrachtenUitFormulier(v, { magTarief }) {
  const ids = alleWaarden(v, 'opdracht_id');
  const klantIds = alleWaarden(v, 'opdracht_klant_id');
  const tariefIds = alleWaarden(v, 'opdracht_tariefafspraak_id');
  const startTijden = alleWaarden(v, 'opdracht_start_tijd');
  const startPlaatsen = alleWaarden(v, 'opdracht_start_plaats');
  const startKms = alleWaarden(v, 'opdracht_start_km');
  const eindTijden = alleWaarden(v, 'opdracht_eind_tijd');
  const eindPlaatsen = alleWaarden(v, 'opdracht_eind_plaats');
  const eindKms = alleWaarden(v, 'opdracht_eind_km');
  const ritIds = alleWaarden(v, 'opdracht_rit_id');
  const eindDagen = alleWaarden(v, 'opdracht_eind_dag');
  const kps = alleWaarden(v, 'opdracht_kp');
  const omschrijvingen = alleWaarden(v, 'opdracht_omschrijving');
  const pauzes = alleWaarden(v, 'opdracht_pauze');
  const opmerkingen = alleWaarden(v, 'opdracht_opmerking');
  const startTvs = alleWaarden(v, 'opdracht_start_tv');
  const eindTvs = alleWaarden(v, 'opdracht_eind_tv');
  const alleStops = verzamelStopsUitFormulier(v);

  const opdrachten = [];
  for (let i = 0; i < klantIds.length; i++) {
    const kp = kps.length && kps[i] !== '-' ? leesKostenplaatsWaarde(kps[i]) : null;
    opdrachten.push({
      id: ids[i] || null,
      klant_id: kp && kp.klant_id !== undefined ? kp.klant_id : klantIds[i] || null,
      rit_id: kp ? kp.rit_id : ritIds.length ? ritIds[i] || null : undefined,
      kostenplaats: kp ? kp.kostenplaats : kps.length ? (klantIds[i] ? 'klant' : null) : undefined,
      omschrijving: omschrijvingen.length ? String(omschrijvingen[i] || '').trim().slice(0, 200) || null : undefined,
      pauze_minuten: pauzes.length ? Math.max(0, Math.min(1440, Math.round(Number(String(pauzes[i] || '0').replace(',', '.')) || 0))) || null : undefined,
      opmerking: opmerkingen.length ? String(opmerkingen[i] || '').trim().slice(0, 500) || null : undefined,
      start_tv: startTvs.length === klantIds.length ? geldigTijdverschil(startTvs[i]) || null : undefined,
      eind_tv: eindTvs.length === klantIds.length ? geldigTijdverschil(eindTvs[i]) || null : undefined,
      tariefafspraak_id: tariefIds.length === klantIds.length ? tariefIds[i] || null : undefined,
      start_tijd: startTijden[i] || null,
      start_plaats: (startPlaatsen[i] || '').trim() || null,
      start_km: startKms[i] !== undefined && startKms[i] !== '' ? Number(startKms[i]) : null,
      eind_tijd: eindTijden[i] || null,
      eind_plaats: (eindPlaatsen[i] || '').trim() || null,
      eind_km: eindKms[i] !== undefined && eindKms[i] !== '' ? Number(eindKms[i]) : null,
      eind_dag: eindDagen[i] !== undefined && eindDagen[i] !== '' && Number.isInteger(Number(eindDagen[i])) ? Math.min(6, Math.max(0, Number(eindDagen[i]))) : null,
      stops: alleStops.filter((s) => s.opdrachtIndex === i),
    });
  }
  return opdrachten;
}

function vervangDagregelsVoorOpdracht(opdrachtId, werkdagId, stops) {
  db.prepare('DELETE FROM dagregels WHERE opdracht_id = ?').run(opdrachtId);
  stops.forEach((s, i) => {
    db.prepare(
      `INSERT INTO dagregels (id, werkdag_id, opdracht_id, volgorde, plaats, activiteit, tijd_aankomst, tijd_vertrek, km_stand, dag, dag_vertrek, tv)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(nieuweId(), werkdagId, opdrachtId, i + 1, s.plaats, s.activiteit, s.tijd_aankomst, s.tijd_vertrek, s.km_stand, s.dag ?? null, s.tijd_vertrek ? s.dag_vertrek ?? null : null, s.tv ?? null);
  });
}

// Slaat alle opdracht-blokken van een werkdag in één keer op: bestaande
// opdrachten (herkend aan hun meegestuurde id) worden bijgewerkt, nieuwe
// blokken worden aangemaakt, en opdrachten die niet meer in het formulier
// voorkomen worden verwijderd (incl. hun stops). Bij het bijwerken van een
// bestaande opdracht door een chauffeur (magTarief: false) wordt de kolom
// tariefafspraak_id helemaal niet aangeraakt, zodat een door de planner
// gekozen tariefafspraak niet per ongeluk wordt gewist.
// Een deel van de dag aan een rit koppelen mag alleen aan een geregistreerde
// rit die nog niet gefactureerd is; de klant komt dan van de rit.
function geldigeRitVoorKoppeling(ritId, huidigRitId = null) {
  if (!ritId) return null;
  const rit = db.prepare("SELECT * FROM ritten WHERE id = ? AND soort = 'registratie' AND status != 'geannuleerd'").get(ritId);
  if (!rit) return null;
  if (rit.factuur_id && rit.id !== huidigRitId) return null;
  return rit;
}

// Tariefafspraak die bij een klant mag (V68): van die klant of algemeen, en actief.
function actieveTarieven() {
  return db.prepare('SELECT t.id, t.naam, t.klant_id, t.type, t.werktype FROM tariefafspraken t WHERE t.actief = 1 ORDER BY t.naam').all();
}
function geldigTariefVoorKlant(tariefId, klantId) {
  if (!tariefId || !klantId) return null;
  const t = db.prepare("SELECT id FROM tariefafspraken WHERE id = ? AND actief = 1 AND (klant_id IS NULL OR klant_id = ?) AND COALESCE(werktype, 'klant') = 'klant'").get(tariefId, klantId);
  return t ? t.id : null;
}

function vervangOpdrachten(werkdagId, opdrachten, { magTarief }) {
  const bestaand = db.prepare('SELECT id, rit_id FROM opdrachten WHERE werkdag_id = ?').all(werkdagId);
  const bestaandeIds = bestaand.map((r) => r.id);
  const geraakteRitten = new Set(bestaand.map((r) => r.rit_id).filter(Boolean));
  const behoudenIds = new Set();

  opdrachten.forEach((o, i) => {
    // Helemaal lege nieuwe regel (niets ingevuld): niet opslaan (V63).
    if (!o.id && !o.start_tijd && !o.eind_tijd && !o.rit_id && !o.klant_id && o.start_km == null && o.eind_km == null && !(o.stops || []).length && !o.omschrijving) return;
    // Rit-koppeling: alleen als het formulier er een veld voor had.
    if (o.rit_id !== undefined) {
      const huidig = bestaand.find((b) => b.id === o.id);
      const rit = geldigeRitVoorKoppeling(o.rit_id, huidig ? huidig.rit_id : null);
      o.rit_id = rit ? rit.id : null;
      if (rit) {
        o.klant_id = rit.klant_id;
        geraakteRitten.add(rit.id);
      }
    }
    // Tarief: kantoor altijd; bij uren op een klant ook de chauffeur (V68).
    const isKlantUren = !o.rit_id && (o.kostenplaats === 'klant' || (o.kostenplaats === undefined && o.klant_id));
    const tariefZet = o.tariefafspraak_id !== undefined && !o.rit_id && magTarief;
    if (tariefZet && isKlantUren) o.tariefafspraak_id = geldigTariefVoorKlant(o.tariefafspraak_id, o.klant_id) || bepaalAutomatischeTariefafspraak(o.klant_id);
    let opdrachtId = o.id && bestaandeIds.includes(o.id) ? o.id : null;
    if (opdrachtId) {
      behoudenIds.add(opdrachtId);
      db.prepare(
        `UPDATE opdrachten SET volgorde = ?, klant_id = ?, start_tijd = ?, start_plaats = ?, start_km = ?, eind_tijd = ?, eind_plaats = ?, eind_km = ?${
          tariefZet ? ', tariefafspraak_id = ?' : ''
        }${o.rit_id !== undefined ? ', rit_id = ?' : ''} WHERE id = ?`
      ).run(
        ...[
          i + 1,
          o.klant_id,
          o.start_tijd,
          o.start_plaats,
          o.start_km,
          o.eind_tijd,
          o.eind_plaats,
          o.eind_km,
          ...(tariefZet ? [o.tariefafspraak_id] : []),
          ...(o.rit_id !== undefined ? [o.rit_id] : []),
          opdrachtId,
        ]
      );
    } else {
      opdrachtId = nieuweId();
      behoudenIds.add(opdrachtId);
      // Alleen "bezig" (= rijdt nu) als het de lopende dag van vandaag is en de
      // chauffeur nergens anders al rijdt (V63). Anders is het een correctie
      // achteraf en dus afgerond.
      const wdInfo = db.prepare('SELECT chauffeur_id, datum FROM werkdagen WHERE id = ?').get(werkdagId) || {};
      const elders = db
        .prepare("SELECT 1 FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE w.chauffeur_id = ? AND o.status = 'bezig' AND o.werkdag_id != ? LIMIT 1")
        .get(wdInfo.chauffeur_id || '', werkdagId);
      const magLopen = wdInfo.datum === vandaagIso() && !elders && !opdrachten.slice(i + 1).length;
      const status = o.eind_tijd || o.eind_km != null || !magLopen ? 'afgerond' : 'bezig';
      db.prepare(
        `INSERT INTO opdrachten (id, werkdag_id, volgorde, klant_id, tariefafspraak_id, start_tijd, start_plaats, start_km, eind_tijd, eind_plaats, eind_km, status, rit_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        opdrachtId,
        werkdagId,
        i + 1,
        o.klant_id,
        tariefZet ? o.tariefafspraak_id : !o.rit_id && isKlantUren ? bepaalAutomatischeTariefafspraak(o.klant_id) : null,
        o.start_tijd,
        o.start_plaats,
        o.start_km,
        o.eind_tijd,
        o.eind_plaats,
        o.eind_km,
        status,
        o.rit_id || null
      );
    }
    if (o.eind_dag !== undefined) db.prepare('UPDATE opdrachten SET eind_dag = ? WHERE id = ?').run(o.eind_tijd ? o.eind_dag : null, opdrachtId);
    if (o.start_tv !== undefined) db.prepare('UPDATE opdrachten SET start_tv = ? WHERE id = ?').run(o.start_tv, opdrachtId);
    if (o.eind_tv !== undefined) db.prepare('UPDATE opdrachten SET eind_tv = ? WHERE id = ?').run(o.eind_tijd ? o.eind_tv : null, opdrachtId);
    // Eindtijd ingevuld bij corrigeren = dit deel is klaar (V63).
    if (o.eind_tijd) db.prepare("UPDATE opdrachten SET status = 'afgerond' WHERE id = ? AND status = 'bezig'").run(opdrachtId);
    if (o.kostenplaats !== undefined) {
      // Een rit die niet (meer) geldig is, valt terug op "geen kostenplaats".
      const kpNieuw = o.kostenplaats === 'rit' && !o.rit_id ? null : o.kostenplaats;
      db.prepare('UPDATE opdrachten SET kostenplaats = ? WHERE id = ?').run(kpNieuw, opdrachtId);
      zetKostenplaatsStatus(opdrachtId, kpNieuw);
    }
    if (o.omschrijving !== undefined) db.prepare('UPDATE opdrachten SET omschrijving = ? WHERE id = ?').run(o.omschrijving, opdrachtId);
    if (o.pauze_minuten !== undefined) db.prepare('UPDATE opdrachten SET pauze_minuten = ? WHERE id = ?').run(o.pauze_minuten, opdrachtId);
    if (o.opmerking !== undefined) db.prepare('UPDATE opdrachten SET opmerking = ? WHERE id = ?').run(o.opmerking, opdrachtId);
    // Eenvoudige uren: tot vóór van = volgende dag; geen km.
    if (o.kostenplaats === 'klant' || o.kostenplaats === 'intern') {
      db.prepare('UPDATE opdrachten SET eind_dag = CASE WHEN eind_tijd IS NOT NULL AND eind_tijd < start_tijd THEN 1 ELSE 0 END WHERE id = ?').run(opdrachtId);
    }
    vervangDagregelsVoorOpdracht(opdrachtId, werkdagId, o.stops);
  });

  for (const id of bestaandeIds) {
    if (!behoudenIds.has(id)) db.prepare('DELETE FROM opdrachten WHERE id = ?').run(id);
  }
  for (const ritId of geraakteRitten) herberekenRit(ritId);
}

// Werkt een bestaande dag (alle opdracht-blokken + hun stops) in één keer bij.
// Begin- en eindtijd van de dag volgen uit de delen (V63): vroegste begin en
// laatste einde. Loopt er nog iets, dan heeft de dag nog geen eindtijd.
function herberekenWerkdagTijden(werkdagId) {
  const wd = db.prepare('SELECT * FROM werkdagen WHERE id = ?').get(werkdagId);
  if (!wd) return;
  const delen = haalOpdrachtenMetDetails(werkdagId);
  let start = null;
  let eind = null;
  let loopt = false;
  for (const o of delen) {
    if (!o.start_tijd) continue;
    const tl = opdrachtTijdlijn(o, o.dagregels || []);
    if (tl.start != null && (start == null || tl.start < start)) start = tl.start;
    if (o.status === 'bezig' || !o.eind_tijd) {
      if (o.status === 'bezig') loopt = true;
      continue;
    }
    if (tl.eind != null && (eind == null || tl.eind > eind)) eind = tl.eind;
  }
  if (start == null) return;
  const hhmm = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const eindTijd = loopt || wd.status === 'bezig' ? null : eind == null ? wd.eind_tijd : eind === 1440 ? '00:00' : hhmm(eind);
  db.prepare('UPDATE werkdagen SET start_tijd = ?, eind_tijd = ? WHERE id = ?').run(hhmm(start), eindTijd, werkdagId);
}

// Afgesloten dag weer openzetten (V64). Optioneel ook het laatste rit-deel
// weer laten doorlopen (eindtijd/km/plaats leeg, rit weer onderweg).
function heropenMeldingHtml(url) {
  const ok = url.searchParams.get('heropend');
  const fout = url.searchParams.get('heropenfout');
  if (ok) return `<div class="melding melding-succes">${escapeHtml(ok.slice(0, 300))}</div>`;
  if (fout) return `<div class="melding melding-fout">${escapeHtml(fout.slice(0, 300))}</div>`;
  return '';
}
function heropenWerkdag(werkdagId, { ookRit = false } = {}) {
  const wd = db.prepare('SELECT * FROM werkdagen WHERE id = ?').get(werkdagId);
  if (!wd) return { fout: 'Dag niet gevonden.' };
  if (dagOpFactuur(wd.id)) return { fout: 'Deze dag staat (deels) op een factuur en kan niet meer open.' };
  if (wd.status === 'bezig' && !ookRit) return { fout: 'Deze dag staat al open.' };
  let ritTekst = '';
  if (ookRit) {
    const delen = haalOpdrachtenMetDetails(wd.id).filter((o) => o.start_tijd);
    let laatste = null;
    let laatsteEind = -1;
    for (const o of delen) {
      const tl = opdrachtTijdlijn(o, o.dagregels || []);
      const e = tl.eind != null ? tl.eind : tl.start;
      if (e != null && e >= laatsteEind) {
        laatsteEind = e;
        laatste = o;
      }
    }
    if (!laatste || !laatste.rit_id) return { fout: 'Het laatste deel van deze dag is geen rit.' };
    if (laatste.status === 'bezig') return { fout: 'Deze rit loopt al.' };
    const rit = db.prepare('SELECT * FROM ritten WHERE id = ?').get(laatste.rit_id);
    if (!rit || rit.factuur_id || rit.status === 'geannuleerd') return { fout: 'Deze rit kan niet meer open (gefactureerd of geannuleerd).' };
    const elders = db
      .prepare(
        `SELECT r.ritnummer FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id LEFT JOIN ritten r ON r.id = o.rit_id
         WHERE w.chauffeur_id = ? AND o.status = 'bezig' LIMIT 1`
      )
      .get(wd.chauffeur_id);
    if (elders) return { fout: `De chauffeur rijdt nu al op ${elders.ritnummer ? `rit ${elders.ritnummer}` : 'iets anders'}. Stop dat eerst.` };
    const ander = rijdtNuOpRit(rit.id);
    if (ander) return { fout: `${ander.naam || 'Een andere chauffeur'} rijdt nu op deze rit.` };
    db.prepare("UPDATE opdrachten SET status = 'bezig', eind_tijd = NULL, eind_km = NULL, eind_plaats = NULL, eind_dag = NULL WHERE id = ?").run(laatste.id);
    db.prepare("UPDATE ritten SET status = 'onderweg', afgerond_op = NULL, factuur_status = CASE WHEN factuur_status = 'vrijgegeven' THEN 'open' ELSE factuur_status END, chauffeur_id = COALESCE(chauffeur_id, ?), bijgewerkt_op = datetime('now') WHERE id = ?").run(wd.chauffeur_id, rit.id);
    herberekenRit(rit.id);
    ritTekst = ` en rit ${rit.ritnummer} loopt weer`;
  }
  db.prepare("UPDATE werkdagen SET status = 'bezig', eind_tijd = NULL WHERE id = ?").run(wd.id);
  return { ok: `De dag staat weer open${ritTekst}.` };
}

function slaVolledigeDagOp(werkdagId, v, { magTarief }) {
  vervangOpdrachten(werkdagId, verzamelOpdrachtenUitFormulier(v, { magTarief }), { magTarief });
  splitsWerkdagOverMiddernacht(werkdagId);
  herstelOnmogelijkRijden();
  herberekenWerkdagTijden(werkdagId);
  // Datum van de dag corrigeren (V43): niet in de toekomst. Een chauffeur alleen
  // binnen zijn correctietermijn; kantoor (magTarief) altijd.
  if (/^\d{4}-\d{2}-\d{2}$/.test(v.datum || '') && v.datum <= vandaagIso() && (magTarief || chauffeurMagDatumInvoeren(v.datum))) {
    db.prepare('UPDATE werkdagen SET datum = ? WHERE id = ?').run(v.datum, werkdagId);
  }
  if (v.liters_verbruikt !== undefined) {
    db.prepare('UPDATE werkdagen SET liters_verbruikt = ? WHERE id = ?').run(
      v.liters_verbruikt !== '' ? Number(v.liters_verbruikt) : null,
      werkdagId
    );
  }
  if (v.ritnummer !== undefined || v.opmerkingen !== undefined) {
    db.prepare('UPDATE werkdagen SET ritnummer = ?, opmerkingen = ? WHERE id = ?').run(
      (v.ritnummer || '').trim() || null,
      (v.opmerkingen || '').trim() || null,
      werkdagId
    );
  }
}

// Maakt een complete, al voorbije dag in één keer aan ("Dag toevoegen").
function maakWerkdagCompleetAan(chauffeurId, v, { magTarief }) {
  const id = nieuweId();
  db.prepare(
    `INSERT INTO werkdagen (id, chauffeur_id, datum, liters_verbruikt, ritnummer, opmerkingen, status) VALUES (?, ?, ?, ?, ?, ?, 'afgerond')`
  ).run(
    id,
    chauffeurId,
    v.datum,
    v.liters_verbruikt !== undefined && v.liters_verbruikt !== '' ? Number(v.liters_verbruikt) : null,
    (v.ritnummer || '').trim() || null,
    (v.opmerkingen || '').trim() || null
  );
  vervangOpdrachten(id, verzamelOpdrachtenUitFormulier(v, { magTarief }), { magTarief });
  return id;
}

// ---- In-app meldingen: nieuwe of gewijzigde routes. Naast de in-app rij
// gaat er, als push is ingesteld, ook direct een pushmelding uit. ----
// ---- Chauffeur-beginscherm: speelse begroetingen (Betuws) per dagdeel/situatie ----
// Chauffeurs voor "Uren per chauffeur": rol chauffeur of iemand met geregistreerde dagen.
function urenChauffeurs() {
  return db
    .prepare(
      `SELECT g.id, g.naam FROM gebruikers g WHERE g.verwijderd = 0
       AND (g.rol = 'chauffeur' OR EXISTS (SELECT 1 FROM werkdagen w WHERE w.chauffeur_id = g.id)) ORDER BY g.naam`
    )
    .all();
}
// Kop met chauffeursnaam en een keuzelijst om naar een andere chauffeur te gaan.
function chauffeurKiezerHtml(chauffeurId) {
  const lijst = urenChauffeurs();
  const huidig = lijst.find((c) => c.id === chauffeurId);
  return `<form method="get" action="/planner/uren" class="chauffeur-kiezer card">
  ${huidig ? `<div class="chauffeur-kiezer-naam"><span class="muted small">Uren van</span><h2>${escapeHtml(huidig.naam)}</h2></div>` : ''}
  <label class="f">Chauffeur<select name="chauffeur" data-auto-submit>
    ${huidig ? '' : '<option value="">— Kies een chauffeur —</option>'}${lijst.map((c) => `<option value="${escapeHtml(c.id)}"${c.id === chauffeurId ? ' selected' : ''}>${escapeHtml(c.naam)}</option>`).join('')}
  </select></label>
  <button class="btn sm">Tonen</button>
</form>`;
}

function formatMinutenKort(minuten) {
  const m = Math.max(0, Math.round(minuten || 0));
  const uren = Math.floor(m / 60);
  const rest = m % 60;
  return `${uren}u ${String(rest).padStart(2, '0')}min`;
}

function begroetingStart(naam, uur, isMaandag) {
  if (isMaandag && uur >= 4 && uur < 11) return `Nije week, ${naam} — gas d'rop!`;
  if (uur < 5) return `Mogguh, voor jou een speciekuip koffie ${naam}!`;
  if (uur < 7) return `Mogguh ${naam}, mooi op tijd keerl!`;
  if (uur < 11) return `Zo kan die wel weer ff eh?! Hup, gas der op ${naam}!`;
  if (uur < 14) return `Zoooo....wakker, ${naam}??`;
  if (uur < 18) return `Middag ${naam}, rommel de dag maar ff vol!`;
  return `Moet jij niet naar bed, ${naam}??!...`;
}

function begroetingEind(naam, gewerkteMinuten, isVrijdag) {
  const uren = gewerkteMinuten / 60;
  if (uren >= 12) return `Lekker gewerkt keerl, ${naam}!`;
  if (isVrijdag) return `Zo ${naam}, week d'r op — geniet van je weekend!`;
  return `Best gelopen, nou gouw naar mama toe ${naam}!`;
}

function formatDatumKort(iso) {
  if (!iso) return '';
  const [j, m, d] = iso.split('-');
  return `${d}-${m}-${j}`;
}

function meldChauffeur(chauffeurId, tekst, routeId = null) {
  if (!chauffeurId) return;
  const meldingId = nieuweId();
  db.prepare('INSERT INTO meldingen (id, gebruiker_id, route_id, tekst) VALUES (?, ?, ?, ?)').run(meldingId, chauffeurId, routeId, tekst);
  stuurPushNaarGebruiker(chauffeurId, {
    titel: branding.bedrijfsnaam,
    tekst,
    url: '/chauffeur/uren',
    meldingId,
  }).catch(() => {});
}

function haalTaakVoorChauffeur(taakId, chauffeurId) {
  return db
    .prepare(
      `SELECT t.*, r.datum AS route_datum, r.chauffeur_id, r.klant_id, k.naam AS klant_naam, k.email AS klant_email
       FROM taken t
       JOIN routes r ON r.id = t.route_id
       LEFT JOIN klanten k ON k.id = r.klant_id
       WHERE t.id = ? AND r.chauffeur_id = ?`
    )
    .get(taakId, chauffeurId);
}

// ---- Week-uitdraai: factureerbaar bedrag per opdrachtgever, gebaseerd op
// afgeronde werkdagen en de daarbij gekozen tariefafspraak. ----
function huidigeWeekBereik() {
  return weekBereikVanDatum(vandaagIso());
}

function haalWeekUitdraai({ van, tot, alleenNietGefactureerd = false, zonderRit = false } = {}) {
  let query = `
    SELECT o.*, w.datum AS datum, w.chauffeur_id AS chauffeur_id, g.naam AS chauffeur_naam,
            k.naam AS klant_naam, t.naam AS tarief_naam, t.type AS tarief_type,
            t.tarief_vast, t.tarief_per_uur, t.tarief_per_km, t.tarief_per_pallet
     FROM opdrachten o
     JOIN werkdagen w ON w.id = o.werkdag_id
     LEFT JOIN gebruikers g ON g.id = w.chauffeur_id
     LEFT JOIN klanten k ON k.id = o.klant_id
     LEFT JOIN tariefafspraken t ON t.id = o.tariefafspraak_id
     WHERE o.status = 'afgerond'
  `;
  const params = [];
  if (van && tot) {
    query += ' AND w.datum BETWEEN ? AND ?';
    params.push(van, tot);
  }
  if (alleenNietGefactureerd) {
    query += ' AND o.gefactureerd = 0 AND o.factuur_id IS NULL';
  }
  if (zonderRit) query += ' AND o.rit_id IS NULL';
  query += " AND COALESCE(o.kostenplaats, '') != 'intern'";
  query += ' ORDER BY w.datum';
  const opdrachten = db.prepare(query).all(...params);

  const groepen = new Map();
  // Delen van een rit (V14+): de opbrengst komt van de rit zelf (vast bedrag,
  // regie of groupage), niet van een tariefafspraak. Per deel een aandeel.
  const ritCache = new Map();
  const ritInfo = (ritId) => {
    if (!ritCache.has(ritId)) {
      const rit = db.prepare('SELECT * FROM ritten WHERE id = ?').get(ritId);
      if (!rit) ritCache.set(ritId, null);
      else {
        const segs = ritSegmenten(ritId);
        const totaal = ritOpbrengst(rit, segs).bedrag || 0;
        const minuten = segs.reduce((t, x) => t + (x.totalen.nettoMinuten || 0), 0);
        const regie = rit.prijs_type === 'regie' && ['uur', 'uur_km', 'km'].includes(rit.regie_soort || 'uur');
        const aandeel = new Map(
          segs.map((x) => {
            let b;
            if (regie) {
              const soort = rit.regie_soort || 'uur';
              b = (soort !== 'km' ? x.uren * (Number(rit.uurtarief) || 0) : 0) + (soort !== 'uur' ? x.km * (Number(rit.km_tarief) || 0) : 0);
            } else b = minuten > 0 ? (totaal * (x.totalen.nettoMinuten || 0)) / minuten : totaal / segs.length;
            return [x.id, b];
          })
        );
        const soortTekst = rit.prijs_type === 'groupage' ? 'groupage' : rit.prijs_type === 'regie' ? 'regie' : 'vast bedrag';
        ritCache.set(ritId, { rit, aandeel, naam: `Rit ${rit.ritnummer} – ${soortTekst}` });
      }
    }
    return ritCache.get(ritId);
  };
  // Waar staat dit deel in de facturatie?
  const factuurStand = (o, ri) => {
    if (ri) {
      if (ri.rit.factuur_id) return 'factuur';
      if (ri.rit.prijs_type === 'groupage') {
        const z = db.prepare("SELECT SUM(factuur_id IS NOT NULL) AS f, SUM(factuur_status = 'vrijgegeven' AND factuur_id IS NULL) AS k, COUNT(*) AS n FROM rit_zendingen WHERE rit_id = ?").get(ri.rit.id);
        if (z.n && z.f === z.n) return 'factuur';
        if (z.n && z.k + z.f === z.n) return 'klaar';
        return 'open';
      }
      return ri.rit.factuur_status === 'vrijgegeven' ? 'klaar' : 'open';
    }
    if (o.factuur_id) return 'factuur';
    if (o.gefactureerd || o.factuur_status === 'gefactureerd') return 'handmatig';
    if (o.factuur_status === 'vrijgegeven') return 'klaar';
    return 'open';
  };
  for (const o of opdrachten) {
    const ri = o.rit_id ? ritInfo(o.rit_id) : null;
    const totalenOpdracht = berekenOpdrachtTotalen(o, haalDagregelsVoorOpdracht(o.id));
    const minuten = totalenOpdracht.nettoMinuten;
    const km = totalenOpdracht.kmTotaal != null ? totalenOpdracht.kmTotaal : 0;
    let pallets = 0;
    let colli = 0;
    if (o.route_id) {
      const som = db
        .prepare('SELECT COALESCE(SUM(aantal_pallets), 0) AS p, COALESCE(SUM(aantal_colli), 0) AS c FROM taken WHERE route_id = ?')
        .get(o.route_id);
      pallets = som.p;
      colli = som.c;
    }
    const key = ri ? `${o.klant_id || 'geen'}|rit:${o.rit_id}` : `${o.klant_id || 'geen'}|${o.tariefafspraak_id || 'geen'}`;
    if (!groepen.has(key)) {
      groepen.set(key, {
        klant_id: o.klant_id,
        klant_naam: o.klant_naam || (ri && ri.rit.prijs_type === 'groupage' ? 'Groupage (meerdere klanten)' : 'Onbekende opdrachtgever'),
        tarief_naam: ri ? ri.naam : o.tarief_naam,
        rit_id: ri ? ri.rit.id : null,
        ritBedrag: ri ? 0 : null,
        stand: { factuur: 0, klaar: 0, handmatig: 0, open: 0 },
        tarief_type: o.tarief_type,
        tarief_vast: o.tarief_vast,
        tarief_per_uur: o.tarief_per_uur,
        tarief_per_km: o.tarief_per_km,
        tarief_per_pallet: o.tarief_per_pallet,
        aantalWerkdagen: 0,
        aantalGefactureerd: 0,
        totaalMinuten: 0,
        totaalKm: 0,
        totaalPallets: 0,
        totaalColli: 0,
        details: [],
      });
    }
    const g = groepen.get(key);
    g.aantalWerkdagen += 1;
    if (o.gefactureerd) g.aantalGefactureerd += 1;
    g.stand[factuurStand(o, ri)] += 1;
    if (ri) g.ritBedrag += ri.aandeel.get(o.id) || 0;
    g.totaalMinuten += minuten;
    g.totaalKm += km;
    g.totaalPallets += pallets;
    g.totaalColli += colli;
    g.details.push({ datum: o.datum, chauffeur_naam: o.chauffeur_naam || 'Onbekend', uren: minuten / 60, km });
  }

  const groepenArray = Array.from(groepen.values()).map((g) => {
    const uren = g.totaalMinuten / 60;
    let bedrag = 0;
    if (g.ritBedrag != null) bedrag = g.ritBedrag;
    else if (g.tarief_type === 'vast_per_rit') bedrag = g.aantalWerkdagen * (g.tarief_vast || 0);
    else if (g.tarief_type === 'per_uur') bedrag = uren * (g.tarief_per_uur || 0);
    else if (g.tarief_type === 'per_km') bedrag = g.totaalKm * (g.tarief_per_km || 0);
    else if (g.tarief_type === 'per_uur_en_km') bedrag = uren * (g.tarief_per_uur || 0) + g.totaalKm * (g.tarief_per_km || 0);
    else if (g.tarief_type === 'per_pallet') bedrag = (g.totaalPallets || g.totaalColli) * (g.tarief_per_pallet || 0);
    return { ...g, uren, bedrag: Math.round(bedrag * 100) / 100 };
  });

  const perKlant = new Map();
  for (const g of groepenArray) {
    const sleutel = g.klant_id || 'geen';
    if (!perKlant.has(sleutel)) {
      perKlant.set(sleutel, {
        klant_id: g.klant_id,
        klant_naam: g.klant_naam,
        uren: 0,
        km: 0,
        pallets: 0,
        colli: 0,
        bedrag: 0,
        aantalWerkdagen: 0,
        aantalGefactureerd: 0,
        stand: { factuur: 0, klaar: 0, handmatig: 0, open: 0 },
        afspraken: [],
      });
    }
    const p = perKlant.get(sleutel);
    p.uren += g.uren;
    p.km += g.totaalKm;
    p.pallets += g.totaalPallets;
    p.colli += g.totaalColli;
    p.bedrag += g.bedrag;
    p.aantalWerkdagen += g.aantalWerkdagen;
    p.aantalGefactureerd += g.aantalGefactureerd;
    for (const k of Object.keys(p.stand)) p.stand[k] += g.stand[k];
    p.afspraken.push(g);
  }

  // Nacalculatie: werkelijke kostprijs (uren x kostprijs/uur + km x kostprijs/km)
  // per opdrachtgever, zodat direct zichtbaar is wat een klant echt oplevert.
  const instellingen = haalInstellingen();
  const kostprijsPerUur = berekenKostprijsPerUur(instellingen);
  const kostprijsPerKm = berekenKostprijsPerKm(instellingen);

  return Array.from(perKlant.values())
    .map((p) => {
      const kosten = round2(p.uren * kostprijsPerUur + p.km * kostprijsPerKm);
      return { ...p, bedrag: round2(p.bedrag), kosten, winst: round2(p.bedrag - kosten) };
    })
    .sort((a, b) => a.klant_naam.localeCompare(b.klant_naam));
}

// Zelfde brondata als haalWeekUitdraai, maar gegroepeerd per datum in plaats
// van per opdrachtgever/tariefafspraak - voor het "Per dag"-kaartjesoverzicht
// (operationeel: wie heeft wat gedaan, los van de facturatietabel).
function haalOpdrachtenPerDag({ van, tot }) {
  const opdrachten = db
    .prepare(
      `SELECT o.*, w.datum AS datum, g.naam AS chauffeur_naam, COALESCE(k.naam, 'Groupage: ' || (SELECT group_concat(naam, ', ') FROM (SELECT DISTINCT kz.naam FROM rit_zendingen z JOIN klanten kz ON kz.id = z.klant_id WHERE z.rit_id = o.rit_id ORDER BY z.volgorde))) AS klant_naam
       FROM opdrachten o
       JOIN werkdagen w ON w.id = o.werkdag_id
       LEFT JOIN gebruikers g ON g.id = w.chauffeur_id
       LEFT JOIN klanten k ON k.id = o.klant_id
       WHERE o.status = 'afgerond' AND w.datum BETWEEN ? AND ?
       ORDER BY w.datum, o.aangemaakt_op`
    )
    .all(van, tot);

  const perDag = new Map();
  for (const o of opdrachten) {
    const totalen = berekenOpdrachtTotalen(o, haalDagregelsVoorOpdracht(o.id));
    if (!perDag.has(o.datum)) perDag.set(o.datum, []);
    perDag.get(o.datum).push({
      klant_naam: o.klant_naam || 'Onbekende opdrachtgever',
      chauffeur_naam: o.chauffeur_naam || 'Onbekend',
      uren: totalen.nettoMinuten / 60,
      km: totalen.kmTotaal,
    });
  }
  return Array.from(perDag.entries())
    .map(([datum, opdrachten]) => ({ datum, opdrachten }))
    .sort((a, b) => a.datum.localeCompare(b.datum));
}

// ---- Dagstaat (PDF) ----
// Alle afgeronde opdrachten in de periode, optioneel gefilterd op klant, met
// hun stops erbij - de brondata voor de dagstaat-PDF (één blok per opdracht,
// naar voorbeeld van het papieren rittenformulier).
function haalOpdrachtenVoorDagstaat({ van, tot, klantId }) {
  const params = [van, tot];
  let query = `
    SELECT o.*, w.datum AS datum, w.ritnummer AS ritnummer, w.opmerkingen AS opmerkingen, g.naam AS chauffeur_naam, k.naam AS klant_naam
    FROM opdrachten o
    JOIN werkdagen w ON w.id = o.werkdag_id
    LEFT JOIN gebruikers g ON g.id = w.chauffeur_id
    LEFT JOIN klanten k ON k.id = o.klant_id
    WHERE o.status = 'afgerond' AND w.datum BETWEEN ? AND ?`;
  if (klantId) {
    query += ' AND o.klant_id = ?';
    params.push(klantId);
  }
  query += ' ORDER BY w.datum, o.aangemaakt_op';
  const opdrachten = db.prepare(query).all(...params);
  return opdrachten.map((o) => {
    const dagregels = haalDagregelsVoorOpdracht(o.id);
    return { ...o, dagregels, totalen: berekenOpdrachtTotalen(o, dagregels) };
  });
}

function activiteitBevat(activiteit, zoekterm) {
  return (activiteit || '').toLowerCase().includes(zoekterm);
}

function formatDatumPdf(iso) {
  if (!iso) return '';
  const [j, m, d] = iso.split('-');
  return `${d}-${m}-${j}`;
}

function formatMinutenPdf(minuten) {
  const m = Math.max(0, Math.round(minuten || 0));
  const uren = Math.floor(m / 60);
  const rest = m % 60;
  return `${uren}u ${String(rest).padStart(2, '0')}min`;
}

// Bouwt de dagstaat-PDF op - één pagina per opdracht(gever-segment), in
// dezelfde opzet als het papieren rittenformulier: bedrijfsnaam, gegevens
// bovenaan, een stops-tabel, en de dagtotalen onderaan.
function genereerDagstaatPdf(opdrachten) {
  const pdf = new PdfDocument();
  const linkerkant = 50;
  const rechterkant = pdf.breedte - 50;
  const kolommen = [
    { titel: 'Plaats', breedte: 140 },
    { titel: 'Aankomst', breedte: 65 },
    { titel: 'Vertrek', breedte: 65 },
    { titel: 'Laden', breedte: 50 },
    { titel: 'Lossen', breedte: 50 },
    { titel: 'Pauze', breedte: 50 },
    { titel: 'Km-stand', breedte: 75 },
  ];

  const tekenTabelHeader = (y) => {
    let x = linkerkant;
    for (const k of kolommen) {
      pdf.tekst(x + 2, y, k.titel, { grootte: 9, vet: true });
      x += k.breedte;
    }
    pdf.lijn(linkerkant, y - 4, rechterkant, y - 4);
    return y - 18;
  };

  const tekenRij = (y, waarden) => {
    let x = linkerkant;
    waarden.forEach((waarde, i) => {
      pdf.tekst(x + 2, y, String(waarde == null ? '' : waarde), { grootte: 9 });
      x += kolommen[i].breedte;
    });
    return y - 16;
  };

  opdrachten.forEach((o, index) => {
    if (index > 0) pdf.nieuwePagina();
    let y = pdf.hoogte - 60;

    pdf.tekst(linkerkant, y, branding.bedrijfsnaam, { grootte: 18, vet: true });
    pdf.tekst(rechterkant - 100, y, 'Dagstaat', { grootte: 14, vet: true });
    y -= 30;
    pdf.lijn(linkerkant, y, rechterkant, y);
    y -= 25;

    const info = [
      ['Datum', formatDatumPdf(o.datum)],
      ['Opdrachtgever', o.klant_naam || '—'],
      ['Naam chauffeur', o.chauffeur_naam || '—'],
      ['Ritnummer', o.ritnummer || '—'],
    ];
    for (const [label, waarde] of info) {
      pdf.tekst(linkerkant, y, `${label}:`, { grootte: 10, vet: true });
      pdf.tekst(linkerkant + 120, y, String(waarde), { grootte: 10 });
      y -= 16;
    }
    if (o.opmerkingen) {
      pdf.tekst(linkerkant, y, 'Opmerkingen:', { grootte: 10, vet: true });
      pdf.tekst(linkerkant + 120, y, o.opmerkingen, { grootte: 10 });
      y -= 16;
    }
    y -= 10;

    y = tekenTabelHeader(y);
    y = tekenRij(y, [o.start_plaats || '—', o.start_tijd || '—', '', '', '', '', o.start_km != null ? o.start_km : '']);

    for (const d of o.dagregels) {
      if (y < 90) {
        pdf.nieuwePagina();
        y = pdf.hoogte - 60;
        y = tekenTabelHeader(y);
      }
      y = tekenRij(y, [
        d.plaats || '—',
        d.tijd_aankomst || '—',
        d.tijd_vertrek || '—',
        activiteitBevat(d.activiteit, 'laden') ? 'X' : '',
        activiteitBevat(d.activiteit, 'lossen') ? 'X' : '',
        activiteitBevat(d.activiteit, 'pauze') ? 'X' : '',
        d.km_stand != null ? d.km_stand : '',
      ]);
    }

    if (y < 110) {
      pdf.nieuwePagina();
      y = pdf.hoogte - 60;
      y = tekenTabelHeader(y);
    }
    y = tekenRij(y, [o.eind_plaats || '—', o.eind_tijd || '—', '', '', '', '', o.eind_km != null ? o.eind_km : '']);

    y -= 25;
    pdf.lijn(linkerkant, y, rechterkant, y);
    y -= 20;

    const totalen = o.totalen || {};
    pdf.tekst(linkerkant, y, 'Beginstand:', { grootte: 10, vet: true });
    pdf.tekst(linkerkant + 90, y, String(o.start_km != null ? o.start_km : '—'), { grootte: 10 });
    pdf.tekst(linkerkant + 250, y, 'Begintijd:', { grootte: 10, vet: true });
    pdf.tekst(linkerkant + 330, y, String(o.start_tijd || '—'), { grootte: 10 });
    y -= 16;
    pdf.tekst(linkerkant, y, 'Eindstand:', { grootte: 10, vet: true });
    pdf.tekst(linkerkant + 90, y, String(o.eind_km != null ? o.eind_km : '—'), { grootte: 10 });
    pdf.tekst(linkerkant + 250, y, 'Eindtijd:', { grootte: 10, vet: true });
    pdf.tekst(linkerkant + 330, y, String(o.eind_tijd || '—'), { grootte: 10 });
    y -= 16;
    pdf.tekst(linkerkant, y, 'Totaal km:', { grootte: 10, vet: true });
    pdf.tekst(linkerkant + 90, y, totalen.kmTotaal != null ? `${totalen.kmTotaal} km` : '—', { grootte: 10 });
    pdf.tekst(linkerkant + 250, y, 'Totaal uren:', { grootte: 10, vet: true });
    pdf.tekst(linkerkant + 330, y, formatMinutenPdf(totalen.nettoMinuten || 0), { grootte: 10 });
  });

  return pdf.build();
}

// Zelfde opzet als haalOpdrachtenPerDag, maar voor het persoonlijke
// weekoverzicht van één chauffeur: gefilterd op zijn eigen dagen, met een
// weektotaal (uren, km) erbij - geen facturatiebedragen, die zijn alleen
// relevant voor de beheerder.
function haalOpdrachtenPerDagVoorChauffeur(chauffeurId, { van, tot }) {
  const opdrachten = db
    .prepare(
      `SELECT o.*, w.datum AS datum, COALESCE(k.naam, 'Groupage: ' || (SELECT group_concat(naam, ', ') FROM (SELECT DISTINCT kz.naam FROM rit_zendingen z JOIN klanten kz ON kz.id = z.klant_id WHERE z.rit_id = o.rit_id ORDER BY z.volgorde))) AS klant_naam
       FROM opdrachten o
       JOIN werkdagen w ON w.id = o.werkdag_id
       LEFT JOIN klanten k ON k.id = o.klant_id
       WHERE o.status = 'afgerond' AND w.chauffeur_id = ? AND w.datum BETWEEN ? AND ?
       ORDER BY w.datum, o.aangemaakt_op`
    )
    .all(chauffeurId, van, tot);

  const perDag = new Map();
  let totaalUren = 0;
  let totaalKm = 0;
  for (const o of opdrachten) {
    const totalen = berekenOpdrachtTotalen(o, haalDagregelsVoorOpdracht(o.id));
    const uren = totalen.nettoMinuten / 60;
    totaalUren += uren;
    totaalKm += totalen.kmTotaal || 0;
    if (!perDag.has(o.datum)) perDag.set(o.datum, []);
    perDag.get(o.datum).push({ klant_naam: o.klant_naam || 'Onbekende opdrachtgever', uren, km: totalen.kmTotaal });
  }
  const dagen = Array.from(perDag.entries())
    .map(([datum, opdrachten]) => ({ datum, opdrachten }))
    .sort((a, b) => a.datum.localeCompare(b.datum));
  return { dagen, totaalUren, totaalKm };
}

// ---- Voertuigen: onderhoud/APK/verzekering-herinneringen & bezetting ----
const HERINNERING_WAARSCHUW_DAGEN = 30;

function vervaldatumStatus(vervaldatum) {
  const vandaag = vandaagIso();
  const drempelIso = addDagen(vandaag, HERINNERING_WAARSCHUW_DAGEN);
  if (vervaldatum < vandaag) return 'verlopen';
  if (vervaldatum <= drempelIso) return 'binnenkort';
  return 'ok';
}

function haalVoertuigenMetAandacht() {
  const voertuigen = db.prepare('SELECT * FROM voertuigen ORDER BY kenteken').all();
  for (const v of voertuigen) {
    const herinneringen = db.prepare('SELECT * FROM voertuig_herinneringen WHERE voertuig_id = ? ORDER BY vervaldatum').all(v.id);
    let beste = null;
    for (const h of herinneringen) {
      const status = vervaldatumStatus(h.vervaldatum);
      if (status === 'ok') continue;
      if (!beste || h.vervaldatum < beste.vervaldatum) beste = { ...h, status };
    }
    v.aandacht_status = beste ? beste.status : 'ok';
    v.eerstvolgende_omschrijving = beste ? `${HERINNERING_TYPE_LABEL[beste.type] || beste.type}${beste.omschrijving ? ' - ' + beste.omschrijving : ''}` : null;
    v.eerstvolgende_vervaldatum = beste ? beste.vervaldatum : null;
  }
  return voertuigen;
}

function huidigeMaandBereik() {
  const vandaag = vandaagIso();
  return { van: `${vandaag.slice(0, 8)}01`, tot: vandaag };
}

function haalVoertuigBezetting(voertuigId, van, tot) {
  const rittenSom = db
    .prepare(`SELECT COALESCE(SUM(afstand_km), 0) AS km FROM ritten WHERE voertuig_id = ? AND datum BETWEEN ? AND ? AND status != 'geannuleerd'`)
    .get(voertuigId, van, tot);
  const rittenDagen = db
    .prepare(`SELECT DISTINCT datum FROM ritten WHERE voertuig_id = ? AND datum BETWEEN ? AND ? AND status != 'geannuleerd'`)
    .all(voertuigId, van, tot);
  const opdrachtenMetVoertuig = db
    .prepare(
      `SELECT o.*, w.datum AS datum FROM opdrachten o
       JOIN werkdagen w ON w.id = o.werkdag_id
       JOIN routes r ON r.id = o.route_id
       WHERE r.voertuig_id = ? AND w.datum BETWEEN ? AND ? AND o.status = 'afgerond'`
    )
    .all(voertuigId, van, tot);

  let km = rittenSom.km || 0;
  let minuten = 0;
  const dagenSet = new Set(rittenDagen.map((r) => r.datum));
  for (const o of opdrachtenMetVoertuig) {
    const totalen = berekenOpdrachtTotalen(o, haalDagregelsVoorOpdracht(o.id));
    minuten += totalen.nettoMinuten;
    if (totalen.kmTotaal != null) km += totalen.kmTotaal;
    dagenSet.add(o.datum);
  }

  const dagenInPeriode = Math.max(1, Math.round((new Date(tot) - new Date(van)) / 86400000) + 1);
  return { totaalKm: km, totaalUren: minuten / 60, dagenIngezet: dagenSet.size, dagenInPeriode };
}

function haalIncidentenOverzicht(statusFilter) {
  let query = `
    SELECT i.*, c.naam AS chauffeur_naam, t.adres AS taak_adres, r.datum AS route_datum, w.datum AS werkdag_datum
    FROM incidenten i
    LEFT JOIN gebruikers c ON c.id = i.chauffeur_id
    LEFT JOIN taken t ON t.id = i.taak_id
    LEFT JOIN routes r ON r.id = t.route_id
    LEFT JOIN werkdagen w ON w.id = i.werkdag_id
  `;
  const params = [];
  if (statusFilter) {
    query += ' WHERE i.status = ?';
    params.push(statusFilter);
  }
  query += ' ORDER BY i.aangemaakt_op DESC';
  return db.prepare(query).all(...params);
}

// ---- Beheerdersdashboard ----
function periodeBereik(type, offset = 0) {
  const vandaag = vandaagIso();
  if (type === 'week') {
    const dezeWeek = weekBereikVanDatum(vandaag);
    return { van: addDagen(dezeWeek.van, offset * 7), tot: addDagen(dezeWeek.tot, offset * 7) };
  }
  return maandBereikVanDatum(vandaag, offset);
}

function berekenPeriodeCijfers({ van, tot }) {
  const ritten = db.prepare(`SELECT * FROM ritten WHERE datum BETWEEN ? AND ? AND status != 'geannuleerd'`).all(van, tot);
  let omzet = 0;
  let kosten = 0;
  for (const r of ritten) {
    omzet += r.klantprijs || 0;
    kosten += r.kostprijs || 0;
  }

  // Ritten tellen hierboven al mee; hier alleen de losse dagen zonder rit.
  const overzicht = haalWeekUitdraai({ van, tot, zonderRit: true });
  for (const k of overzicht) omzet += k.bedrag;

  // Werkelijke kostprijs van de gereden/gewerkte uren en kilometers uit de
  // urenregistratie, op basis van de kostprijsinstellingen (per_km/per_uur) -
  // dit is de nacalculatie, los van de aparte (handmatige) ritten-planning.
  const opdrachtenAlles = db
    .prepare(
      `SELECT o.* FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.status = 'afgerond' AND w.datum BETWEEN ? AND ?`
    )
    .all(van, tot);
  const instellingen = haalInstellingen();
  const kostprijsPerUur = berekenKostprijsPerUur(instellingen);
  const kostprijsPerKm = berekenKostprijsPerKm(instellingen);
  let minuten = 0;
  let kmTotaal = 0;
  for (const o of opdrachtenAlles) {
    const totalen = berekenOpdrachtTotalen(o, haalDagregelsVoorOpdracht(o.id));
    minuten += totalen.nettoMinuten;
    kmTotaal += totalen.kmTotaal || 0;
    kosten += o.tolkosten || 0;
  }
  kosten += (minuten / 60) * kostprijsPerUur + kmTotaal * kostprijsPerKm;

  return {
    omzet: Math.round(omzet * 100) / 100,
    kosten: Math.round(kosten * 100) / 100,
    marge: Math.round((omzet - kosten) * 100) / 100,
    uren: minuten / 60,
    aantalRitten: ritten.length,
  };
}

function haalVerliesRitten({ limiet = 5 } = {}) {
  return db
    .prepare(
      `SELECT r.*, k.naam AS klant_naam FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id
       WHERE r.klantprijs IS NOT NULL AND r.klantprijs < r.kostprijs AND r.status != 'geannuleerd'
       ORDER BY r.datum DESC LIMIT ?`
    )
    .all(limiet);
}

function haalRisicoTaken() {
  const vandaag = vandaagIso();
  const taken = db
    .prepare(
      `SELECT t.*, r.datum AS route_datum, c.naam AS chauffeur_naam
       FROM taken t
       JOIN routes r ON r.id = t.route_id
       LEFT JOIN gebruikers c ON c.id = r.chauffeur_id
       WHERE t.status != 'afgerond' AND t.tijdvenster_tot IS NOT NULL AND r.datum <= ?
       ORDER BY r.datum, t.tijdvenster_tot`
    )
    .all(vandaag);
  const nuTijd = huidigeTijd();
  const resultaat = [];
  for (const t of taken) {
    const verstreken = `${t.route_datum}T${t.tijdvenster_tot}` < `${vandaag}T${nuTijd}`;
    if (verstreken) {
      resultaat.push({ ...t, risico: 'verlopen' });
      continue;
    }
    if (t.route_datum === vandaag) {
      const [uu, mm] = t.tijdvenster_tot.split(':').map(Number);
      const [nu2, nm] = nuTijd.split(':').map(Number);
      if (uu * 60 + mm - (nu2 * 60 + nm) <= 60) resultaat.push({ ...t, risico: 'binnenkort' });
    }
  }
  return resultaat;
}

function haalTopOpdrachtgevers({ van, tot, limiet = 5 }) {
  const rittenPerKlant = db
    .prepare(
      `SELECT k.id AS klant_id, k.naam AS klant_naam, COALESCE(SUM(r.klantprijs), 0) AS omzet, COALESCE(SUM(r.kostprijs), 0) AS kosten
       FROM ritten r JOIN klanten k ON k.id = r.klant_id
       WHERE r.datum BETWEEN ? AND ? AND r.status != 'geannuleerd'
       GROUP BY k.id`
    )
    .all(van, tot);
  const werkdagOverzicht = haalWeekUitdraai({ van, tot, zonderRit: true });

  const combined = new Map();
  for (const r of rittenPerKlant) {
    combined.set(r.klant_id, { klant_naam: r.klant_naam, omzet: r.omzet, kosten: r.kosten });
  }
  for (const w of werkdagOverzicht) {
    if (!w.klant_id) continue;
    const bestaand = combined.get(w.klant_id) || { klant_naam: w.klant_naam, omzet: 0, kosten: 0 };
    bestaand.omzet += w.bedrag;
    combined.set(w.klant_id, bestaand);
  }
  return Array.from(combined.values())
    .map((k) => ({ ...k, marge: k.omzet - k.kosten }))
    .sort((a, b) => b.omzet - a.omzet)
    .slice(0, limiet);
}

function haalOmzetTrend({ aantalPeriodes = 8, type = 'week' } = {}) {
  const resultaat = [];
  for (let i = aantalPeriodes - 1; i >= 0; i--) {
    const { van, tot } = periodeBereik(type, -i);
    const cijfers = berekenPeriodeCijfers({ van, tot });
    const label = type === 'week' ? van.slice(5) : van.slice(0, 7);
    resultaat.push({ label, omzet: cijfers.omzet, marge: cijfers.marge });
  }
  return resultaat;
}

function haalNogTeFactureren() {
  // Afgeronde ritten die nog niet op een factuur staan (groupage: de zendingen
  // die nog niet gefactureerd zijn) + losse dagen zonder rit.
  const rittenSom =
    (db.prepare(`SELECT COALESCE(SUM(klantprijs), 0) AS bedrag FROM ritten WHERE status = 'afgerond' AND gefactureerd = 0 AND factuur_id IS NULL AND COALESCE(prijs_type, '') != 'groupage' AND klantprijs IS NOT NULL`).get()
      .bedrag || 0) +
    (db.prepare(`SELECT COALESCE(SUM(z.prijs), 0) AS bedrag FROM rit_zendingen z JOIN ritten r ON r.id = z.rit_id WHERE r.status = 'afgerond' AND z.factuur_id IS NULL`).get().bedrag || 0);
  const werkdagOverzicht = haalWeekUitdraai({ alleenNietGefactureerd: true, zonderRit: true });
  const werkdagSom = werkdagOverzicht.reduce((som, k) => som + k.bedrag, 0);
  return Math.round((rittenSom + werkdagSom) * 100) / 100;
}

// Afgeronde opdrachten met een opdrachtgever maar zonder gekoppelde
// tariefafspraak: hiervoor kan geen bedrag worden berekend (blijft overal
// €0,00 tellen), meestal omdat de opdrachtgever meerdere tariefafspraken
// heeft en de planner nog moet kiezen welke van toepassing is (bij precies
// één actieve tariefafspraak gebeurt de koppeling automatisch).
function haalOpdrachtenZonderTariefafspraak() {
  return db
    .prepare(
      `SELECT o.id, k.naam AS klant_naam FROM opdrachten o
       JOIN klanten k ON k.id = o.klant_id
       WHERE o.status = 'afgerond' AND o.tariefafspraak_id IS NULL
       ORDER BY k.naam`
    )
    .all();
}

function haalDashboardData(periodeType) {
  const huidig = periodeBereik(periodeType, 0);
  const vorig = periodeBereik(periodeType, -1);
  const cijfersHuidig = berekenPeriodeCijfers(huidig);
  const cijfersVorig = berekenPeriodeCijfers(vorig);
  const voertuigen = haalVoertuigenMetAandacht();
  return {
    periodeType,
    huidig,
    vorig,
    cijfersHuidig,
    cijfersVorig,
    verliesRitten: haalVerliesRitten(),
    voertuigenMetAandacht: voertuigen.filter((v) => v.aandacht_status !== 'ok'),
    openIncidenten: haalIncidentenOverzicht('open'),
    risicoTaken: haalRisicoTaken(),
    opdrachtenZonderTarief: haalOpdrachtenZonderTariefafspraak(),
    topOpdrachtgevers: haalTopOpdrachtgevers({ van: huidig.van, tot: huidig.tot }),
    voertuigenBezetting: voertuigen.map((v) => ({ ...v, bezetting: haalVoertuigBezetting(v.id, huidig.van, huidig.tot) })),
    nogTeFactureren: haalNogTeFactureren(),
    trend: haalOmzetTrend({ aantalPeriodes: 8, type: periodeType === 'maand' ? 'maand' : 'week' }),
  };
}

function csvVeld(waarde) {
  let tekst = String(waarde ?? '');
  // Tegen formule-injectie in Excel: tekst die met = + - @ (of tab/CR) begint
  // krijgt een apostrof ervoor, zodat Excel het als gewone tekst toont.
  if (/^[=+\-@\t\r]/.test(tekst)) tekst = "'" + tekst;
  if (/[;"\n\r]/.test(tekst)) {
    return '"' + tekst.replace(/"/g, '""') + '"';
  }
  return tekst;
}

function csvGetal(n) {
  return (Number(n) || 0).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const RIT_STATUSSEN = ['gepland', 'onderweg', 'afgerond', 'geannuleerd'];

const BESTAND_CONTENT_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.heic': 'image/heic',
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    // Datum-/tijdparameters in de adresregel (?datum=, ?van=, ?tot=) opschonen.
    for (const k of [...new Set(url.searchParams.keys())]) {
      const waarden = url.searchParams.getAll(k);
      const schoon = waarden.map((w) => schoonVeld(k, w));
      if (schoon.some((w, i) => w !== waarden[i])) {
        url.searchParams.delete(k);
        schoon.forEach((w) => url.searchParams.append(k, w));
      }
    }
    const { pathname } = url;
    const methode = req.method;

    // Beveiligingsheaders: CSP, HSTS, framing, permissies (src/beveiliging.js).
    zetBeveiligingsHeaders(res, { https: (process.env.APP_URL || '').startsWith('https'), pad: pathname });

    // Alleen GET/HEAD/POST (en OPTIONS) — al het andere weigeren.
    if (!['GET', 'HEAD', 'POST', 'OPTIONS'].includes(methode)) {
      res.writeHead(405, { Allow: 'GET, HEAD, POST' });
      return res.end();
    }

    // Schrijvende verzoeken alleen vanaf de eigen site (bescherming tegen CSRF).
    if (!herkomstToegestaan(req, process.env.APP_URL)) {
      return stuurHtml(res, 403, 'Verzoek geweigerd.');
    }

    // Manifest: iOS krijgt het vierkante icoon (anders legt iOS er een glaseffect
    // over), andere apparaten het ronde icoon — net als WorkPortal.
    if (methode === 'GET' && pathname === '/manifest.webmanifest') {
      const ios = /iPhone|iPad|iPod/.test(req.headers['user-agent'] || '');
      const icons = ios
        ? [180, 192, 512].map((n) => ({ src: `/img/wp-app-${n}.png`, sizes: `${n}x${n}`, type: 'image/png', purpose: 'any' }))
        : [96, 144, 192, 256, 384, 512].map((n) => ({ src: `/img/wp-round-${n}.png`, sizes: `${n}x${n}`, type: 'image/png', purpose: 'any' }));
      const manifest = {
        name: branding.appNaam,
        short_name: branding.appNaam,
        start_url: '/',
        display: 'standalone',
        background_color: '#FFFFFF',
        theme_color: '#0A0A96',
        id: '/',
        scope: '/',
        icons,
      };
      res.writeHead(200, { 'Content-Type': 'application/manifest+json', Vary: 'User-Agent', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(manifest));
      return;
    }

    if (methode === 'GET' && pathname !== '/' && serveerStatischBestand(req, res, pathname)) {
      return;
    }

    // ---- Gezondheidscontrole voor Docker (HEALTHCHECK) en Portainer ----
    if (methode === 'GET' && pathname === '/health') {
      db.prepare('SELECT 1').get();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'ok', version: APP_VERSIE }));
      return;
    }

    // ---- Inloggen: e-mailcode + pincode per apparaat (zie src/inloggen.js) ----
    if (await behandelInloggen(req, res, url, { leesFormulier, stuurHtml, redirect })) return;

    // Controle door de app bij terugkeren (zie public/app.js): nog ontgrendeld?
    if (methode === 'GET' && pathname === '/sessie/status') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(sessieStatus(req)));
      return;
    }

    const gebruiker = huidigeGebruiker(req);

    if (pathname === '/') {
      if (!gebruiker) return redirect(res, '/login');
      if (kan(gebruiker, 'mijnwerk')) return redirect(res, '/chauffeur');
      if (kan(gebruiker, 'planning') || kan(gebruiker, 'ritbeheer')) return redirect(res, kan(gebruiker, 'overzichten') ? '/planner/dashboard' : '/rit');
      return redirect(res, '/account');
    }

    if (!gebruiker) {
      // Niet ingelogd: naar het inlogscherm (pincode als dit apparaat al bekend is) en daarna terug.
      // Bij een formulier (POST) terug naar de pagina waar het formulier stond.
      let terugPad = methode === 'GET' ? pathname + url.search : '';
      if (!terugPad && req.headers.referer) {
        try {
          const r = new URL(req.headers.referer);
          if (r.host === req.headers.host) terugPad = r.pathname + r.search;
        } catch {
          /* geen geldige referer */
        }
      }
      const terug = terugPad ? `?volgende=${encodeURIComponent(terugPad)}` : '';
      return redirect(res, '/login' + terug);
    }

    // ---- Rechten per module: elk scherm valt onder één module ----
    const vereiste = vereisteVoorPad(pathname, methode);
    if (vereiste && !vereiste.eigenControle && !kan(gebruiker, vereiste.module, vereiste.niveau)) {
      return stuurHtml(
        res,
        403,
        layout({
          titel: 'Geen toegang',
          actief: '',
          gebruiker,
          inhoud: `<div class="card"><h1>Geen toegang</h1><p class="muted">Je functierol heeft geen rechten voor dit onderdeel${vereiste.niveau > 1 ? ' (of alleen om te bekijken)' : ''}. Vraag een beheerder om je rechten aan te passen.</p><p><a class="btn" href="/">Naar het beginscherm</a></p></div>`,
        })
      );
    }

    // ---- Beheer, Mijn account, menu en zoeken (zie src/beheer.js) ----
    if (await behandelBeheer(req, res, url, gebruiker, { leesFormulier, leesJson, stuurJson, stuurHtml, redirect, layout, herberekenOpenRitten })) return;

    // Alles hierna vereist een ingelogde gebruiker.
    if (!gebruiker) return redirect(res, '/login');

    // ---- Facturatie (zie src/facturatie.js) ----
    if (await behandelRlzSync(req, res, url, gebruiker, { leesFormulier, stuurHtml, redirect, layout })) return;
    if (await behandelFacturatie(req, res, url, gebruiker, { leesFormulier, stuurHtml, stuurJson, redirect, layout, opdrachtFactuurInfo, ritSegmenten, herberekenRit })) return;
    // Blauwe dagbalk (V49): naar de vorige/volgende dag van hetzelfde deel/rit.
    if (pathname === '/dag/wissel' && methode === 'GET') {
      const o = db.prepare('SELECT o.id, o.rit_id, w.chauffeur_id, w.datum FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.id = ?').get(String(url.searchParams.get('opdracht') || ''));
      const eigen = o && o.chauffeur_id === gebruiker.id;
      const kantoor = kan(gebruiker, 'chauffeurs', LEZEN);
      if (!o || (!eigen && !kantoor)) return stuurHtml(res, 404, 'Dag niet gevonden.');
      const plus = url.searchParams.get('richting') === 'vorige' ? -1 : 1;
      const doelDatum = addDagen(o.datum, plus);
      const wd =
        (o.rit_id && db.prepare('SELECT w.id FROM werkdagen w JOIN opdrachten x ON x.werkdag_id = w.id WHERE w.chauffeur_id = ? AND w.datum = ? AND x.rit_id = ? LIMIT 1').get(o.chauffeur_id, doelDatum, o.rit_id)) ||
        db.prepare('SELECT id FROM werkdagen WHERE chauffeur_id = ? AND datum = ? ORDER BY aangemaakt_op LIMIT 1').get(o.chauffeur_id, doelDatum);
      if (!wd) return redirect(res, kantoor && !eigen ? `/planner/chauffeurs/${o.chauffeur_id}/uren` : '/chauffeur/uren');
      return redirect(res, kantoor ? `/planner/chauffeurs/${o.chauffeur_id}/uren/${wd.id}` : `/chauffeur/uren/${wd.id}`);
    }
    // ---- Viewers: PDF, Excel/CSV, Word, e-mail, afbeelding (zie src/viewers.js) ----
    if (await behandelViewers(req, res, url, gebruiker, { stuurHtml })) return;
    // ---- Adres zoeken (Google Maps / OpenRouteService), zie src/adres.js ----
    if (await behandelAdres(req, res, url, gebruiker, { stuurJson })) return;
    // ---- Ritten (zie src/ritten.js) ----
    if (
      await behandelRitten(req, res, url, gebruiker, {
        leesFormulier,
        stuurHtml,
        redirect,
        layout,
        ritSegmenten,
        herberekenRit,
        splitsOverMiddernacht,
        kostprijzen: () => {
          const i = haalInstellingen();
          return { perUur: berekenKostprijsPerUur(i) || 0, perKm: berekenKostprijsPerKm(i) || 0 };
        },
      })
    )
      return;

    // ---- Geüploade bestanden (CMR, pakbon, foto's, handtekening) ----
    // Alleen voor wie er recht op heeft: planning/wagenpark/chauffeurs (lezen),
    // of de chauffeur van wie de melding of de taak is.
    const bestandMatch = pathname.match(/^\/bestanden\/([^/]+)$/);
    if (bestandMatch && methode === 'GET') {
      let naam;
      try {
        naam = decodeURIComponent(bestandMatch[1]);
      } catch {
        return stuurHtml(res, 400, 'Ongeldige naam.');
      }
      if (!magGeuploadBestandZien(gebruiker, naam)) return stuurHtml(res, 404, 'Bestand niet gevonden.');
      if (!bestandBestaat(naam)) return stuurHtml(res, 404, 'Bestand niet gevonden.');
      const volledigPad = bestandPad(naam);
      const ext = path.extname(volledigPad).toLowerCase();
      const contentType = BESTAND_CONTENT_TYPES[ext] || 'application/octet-stream';
      // Inline alleen als de inhoud bij het type past (inline_type).
      const kopBytes = Buffer.alloc(16);
      try {
        const fd = fs.openSync(volledigPad, 'r');
        fs.readSync(fd, kopBytes, 0, 16, 0);
        fs.closeSync(fd);
      } catch {
        /* leeg */
      }
      const echtType = bestandTypeUitInhoud(kopBytes);
      const alsPdf = ext === '.pdf' && echtType === '.pdf';
      const alsFoto = ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext) && !!echtType && echtType !== '.pdf' && echtType !== '.heic';
      const inline = url.searchParams.get('download') !== '1' && (alsPdf || alsFoto);
      if (alsPdf) res.removeHeader('Content-Security-Policy');
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'private, no-store',
        // PDF's zonder CSP (de PDF-weergave van de browser weigert die); al het
        // andere dat inline getoond wordt in een strenge sandbox.
        ...(alsPdf ? { 'X-Frame-Options': 'SAMEORIGIN' } : { 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" }),
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${path.basename(volledigPad).replace(/[^\w.-]/g, '_')}"`,
      });
      const stroom = fs.createReadStream(volledigPad);
      stroom.on('error', () => res.destroy());
      stroom.pipe(res);
      return;
    }

    // ---- Planner-routes ----
    if (pathname.startsWith('/planner')) {

      if (methode === 'GET' && pathname === '/planner/dashboard') {
        const periodeType = url.searchParams.get('periode') === 'week' ? 'week' : 'maand';
        return stuurHtml(
          res,
          200,
          layout({ titel: 'Bedrijfsdashboard', actief: 'bedrijfsdashboard', gebruiker, inhoud: pagDashboard(haalDashboardData(periodeType)) })
        );
      }

      // Vanaf V14 worden ritten niet meer vooraf gepland: naar het rittenoverzicht.
      if (methode === 'GET' && pathname === '/planner') {
        if (kan(gebruiker, 'ritbeheer') || kan(gebruiker, 'facturatie')) return redirect(res, '/rit');
        return redirect(res, '/chauffeur');
      }
      if (methode === 'GET' && pathname === '/planner/oude-ritten') {
        const datumFilter = url.searchParams.get('datum') || '';
        const ritten = haalRitten({ datum: datumFilter || undefined });
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Ritten',
            actief: 'ritten',
            gebruiker,
            inhoud: pagRittenOverzicht({ ritten, datumFilter }),
          })
        );
      }

      // De al toegewezen chauffeur (en voertuig) blijven altijd kiesbaar, ook als die
      // persoon geen chauffeursrol (meer) heeft — anders gaat de koppeling bij opslaan verloren.
      const laadFormulierData = (rit = null) => ({
        klanten: db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all(),
        voertuigen: db.prepare('SELECT * FROM voertuigen WHERE actief = 1 OR id = ? ORDER BY kenteken').all(rit?.voertuig_id || ''),
        chauffeurs: db
          .prepare("SELECT * FROM gebruikers WHERE (rol = 'chauffeur' AND actief = 1 AND verwijderd = 0) OR id = ? ORDER BY naam")
          .all(rit?.chauffeur_id || ''),
        toltarieven: haalToltarieven({ alleenActief: true }),
        margePercentage: haalInstellingen().marge_percentage,
        routeBerekeningActief: routeBerekeningActief(),
      });

      if (methode === 'GET' && pathname === '/planner/ritten/nieuw') {
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Nieuwe rit',
            actief: 'ritten',
            gebruiker,
            inhoud: pagRitFormulier({ rit: null, geselecteerdeTolIds: [], ...laadFormulierData() }),
          })
        );
      }

      if (methode === 'POST' && pathname === '/planner/ritten/nieuw') {
        const v = await leesFormulier(req);
        const stops = verzamelRitStops(v);
        if (stops.length) {
          v.ophaal_adres = stops[0].adres;
          v.aflever_adres = stops[stops.length - 1].adres;
        }
        if (!v.datum || !v.ophaal_adres || !v.aflever_adres) {
          return stuurHtml(
            res,
            400,
            layout({
              titel: 'Nieuwe rit',
              actief: 'ritten',
              gebruiker,
              inhoud: pagRitFormulier({
                rit: v,
                geselecteerdeTolIds: alleWaarden(v, 'tol_ids'),
                ...laadFormulierData(),
                fout: 'Vul minimaal een datum en één stop met adres in.',
                stops,
              }),
            })
          );
        }
        const ritId = nieuweId();
        db.prepare(
          `INSERT INTO ritten (id, datum, ophaal_adres, aflever_adres, klant_id, voertuig_id, chauffeur_id, status, opmerkingen, naam, start_tijd, start_plaats, ritnummer)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          ritId,
          v.datum,
          v.ophaal_adres,
          v.aflever_adres,
          v.klant_id || null,
          v.voertuig_id || null,
          v.chauffeur_id || null,
          RIT_STATUSSEN.includes(v.status) ? v.status : 'gepland',
          v.opmerkingen || null,
          (v.naam || '').trim() || null,
          v.start_tijd || null,
          (v.start_plaats || '').trim() || null,
          volgendRitnummer()
        );
        slaRitStopsOp(ritId, stops);
        slaRitPrijsOp(ritId, v);
        return redirect(res, '/planner');
      }

      const ritBewerkMatch = pathname.match(/^\/planner\/ritten\/([^/]+)\/bewerken$/);
      if (ritBewerkMatch) {
        const ritId = ritBewerkMatch[1];
        const bestaandeRit = db.prepare('SELECT * FROM ritten WHERE id = ?').get(ritId);
        if (!bestaandeRit) return stuurHtml(res, 404, 'Rit niet gevonden.');

        const opFactuur = bestaandeRit.factuur_id ? db.prepare('SELECT nummer FROM facturen WHERE id = ?').get(bestaandeRit.factuur_id) : null;
        if (methode === 'GET') {
          return stuurHtml(
            res,
            200,
            layout({
              titel: 'Rit bewerken',
              actief: 'ritten',
              gebruiker,
              inhoud: pagRitFormulier({
                fout: bestaandeRit.factuur_id ? `Deze rit staat op ${opFactuur && opFactuur.nummer ? `factuur ${opFactuur.nummer}` : 'een conceptfactuur'} en kan niet meer worden gewijzigd.` : bestaandeRit.factuur_status === 'vrijgegeven' ? 'Let op: deze rit is vrijgegeven voor facturatie. Wijzigingen komen mee op de factuur.' : undefined,
                rit: bestaandeRit,
                stops: haalRitStops(bestaandeRit),
                geselecteerdeTolIds: haalGeselecteerdeTolIds(ritId),
                ...laadFormulierData(bestaandeRit),
              }),
            })
          );
        }

        if (methode === 'POST') {
          const v = await leesFormulier(req);
          if (bestaandeRit.factuur_id) return redirect(res, `/planner/ritten/${encodeURIComponent(ritId)}/bewerken`);
          const stops = verzamelRitStops(v);
          if (stops.length) {
            v.ophaal_adres = stops[0].adres;
            v.aflever_adres = stops[stops.length - 1].adres;
          }
          if (!v.datum || !v.ophaal_adres || !v.aflever_adres) {
            return stuurHtml(
              res,
              400,
              layout({
                titel: 'Rit bewerken',
                actief: 'ritten',
                gebruiker,
                inhoud: pagRitFormulier({
                  rit: { ...bestaandeRit, ...v },
                  geselecteerdeTolIds: alleWaarden(v, 'tol_ids'),
                  ...laadFormulierData(bestaandeRit),
                  fout: 'Vul minimaal een datum en één stop met adres in.',
                  stops,
                }),
              })
            );
          }
          db.prepare(
            `UPDATE ritten SET datum=?, ophaal_adres=?, aflever_adres=?, klant_id=?, voertuig_id=?, chauffeur_id=?, status=?, opmerkingen=?,
               naam=?, start_tijd=?, start_plaats=?, bijgewerkt_op=datetime('now')
             WHERE id=?`
          ).run(
            v.datum,
            v.ophaal_adres,
            v.aflever_adres,
            v.klant_id || null,
            v.voertuig_id || null,
            v.chauffeur_id || null,
            RIT_STATUSSEN.includes(v.status) ? v.status : 'gepland',
            v.opmerkingen || null,
            (v.naam || '').trim() || null,
            v.start_tijd || null,
            (v.start_plaats || '').trim() || null,
            ritId
          );
          if (stops.length) slaRitStopsOp(ritId, stops);
          slaRitPrijsOp(ritId, v);
          // Niet meer afgerond? Dan ook niet meer klaar om te factureren.
          db.prepare("UPDATE ritten SET factuur_status = 'open', vrijgegeven_op = NULL WHERE id = ? AND status != 'afgerond' AND factuur_status = 'vrijgegeven'").run(ritId);
          return redirect(res, '/planner');
        }
      }

      const ritVerwijderMatch = pathname.match(/^\/planner\/ritten\/([^/]+)\/verwijderen$/);
      if (ritVerwijderMatch && methode === 'POST') {
        // Een rit die op een factuur staat, blijft bewaard.
        db.prepare('DELETE FROM ritten WHERE id = ? AND factuur_id IS NULL').run(ritVerwijderMatch[1]);
        return redirect(res, '/planner');
      }

      const ritGefactureerdMatch = pathname.match(/^\/planner\/ritten\/([^/]+)\/gefactureerd$/);
      if (ritGefactureerdMatch && methode === 'POST') {
        // Handmatig (buiten de app om gefactureerd): niet voor ritten op een factuur in de app.
        db.prepare(
          "UPDATE ritten SET gefactureerd = 1 - gefactureerd, factuur_status = CASE WHEN gefactureerd = 1 THEN 'open' ELSE 'gefactureerd' END WHERE id = ? AND factuur_id IS NULL"
        ).run(ritGefactureerdMatch[1]);
        return redirect(res, '/rit?tab=afgerond');
      }

      // ---- Back-ups ----
      if (pathname === '/planner/backups' && methode === 'GET') {
        const succes = url.searchParams.get('succes') === '1';
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Back-ups',
            actief: 'backups',
            gebruiker,
            inhoud: pagBackups({
                tabs: beheerTabs('backups'),
              backups: lijstBackups(),
              succes,
              fout: url.searchParams.get('fout') || '',
              oneDriveGeconfigureerd: oneDriveGeconfigureerd(),
              oneDriveGekoppeld: oneDriveGekoppeld(),
              herstelGestart: url.searchParams.get('herstel') === '1',
              ophaalStatus: bestandenOphaalStatus(),
              ontbrekendeBestanden: aantalOntbrekendeBestanden(),
            }),
          })
        );
      }

      // Back-ups bevatten álle gegevens; downloaden, maken, terugzetten,
      // bestanden ophalen en OneDrive (los)koppelen: alleen voor beheerders.
      if (
        !gebruiker.is_beheerder &&
        ((methode === 'POST' &&
          (pathname === '/planner/backups/nu' ||
            pathname === '/planner/backups/herstellen' ||
            pathname === '/planner/backups/bestanden-ophalen' ||
            pathname.startsWith('/planner/backups/onedrive/'))) ||
          /^\/planner\/backups\/[^/]+\/(download|onedrive-opnieuw)$/.test(pathname))
      ) {
        return redirect(res, '/planner/backups?fout=' + encodeURIComponent('Alleen een beheerder kan dit doen.'));
      }

      // ---- Overzetten vanaf de oude omgeving ----
      if (pathname === '/planner/backups/herstellen' && methode === 'POST') {
        let bestanden;
        try {
          ({ bestanden } = await leesMultipart(req, { maxBytes: 250 * 1024 * 1024 }));
          const db_bestand = bestanden.find((b) => b.veld === 'database' && b.data && b.data.length);
          zetDatabaseKlaarVoorHerstel(db_bestand && db_bestand.data);
          logActie(gebruiker, 'Database teruggezet (herstel gestart)', 'backup');
        } catch (fout) {
          return redirect(res, '/planner/backups?fout=' + encodeURIComponent(fout.message));
        }
        herstartBinnenkort();
        return redirect(res, '/planner/backups?herstel=1');
      }

      if (pathname === '/planner/backups/bestanden-ophalen' && methode === 'POST') {
        const v = await leesFormulier(req);
        try {
          startBestandenOphalen({ url: v.oude_url, email: v.email, wachtwoord: v.wachtwoord });
        } catch (fout) {
          return redirect(res, '/planner/backups?fout=' + encodeURIComponent(fout.message));
        }
        return redirect(res, '/planner/backups#overzetten');
      }

      if (pathname === '/planner/backups/nu' && methode === 'POST') {
        try {
          maakBackup();
        } catch (fout) {
          console.error('Handmatige back-up mislukt:', fout.message);
        }
        return redirect(res, '/planner/backups?succes=1');
      }

      const backupDownloadMatch = pathname.match(/^\/planner\/backups\/([^/]+)\/download$/);
      if (backupDownloadMatch && methode === 'GET') {
        try {
          const bestandNaam = decodeURIComponent(backupDownloadMatch[1]);
          const volledigPad = backupBestandPad(bestandNaam);
          if (!fs.existsSync(volledigPad) || !fs.statSync(volledigPad).isFile()) return stuurHtml(res, 404, 'Back-up niet gevonden.');
          logActie(gebruiker, 'Back-up gedownload', 'backup', null, path.basename(volledigPad));
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${path.basename(volledigPad)}"`,
            'Cache-Control': 'no-store',
          });
          const stroom = fs.createReadStream(volledigPad);
          stroom.on('error', () => res.destroy());
          stroom.pipe(res);
          return;
        } catch {
          return stuurHtml(res, 400, 'Ongeldige back-up.');
        }
      }

      const backupOneDriveOpnieuwMatch = pathname.match(/^\/planner\/backups\/([^/]+)\/onedrive-opnieuw$/);
      if (backupOneDriveOpnieuwMatch && methode === 'POST') {
        await uploadBackupNaarOneDrive(backupOneDriveOpnieuwMatch[1]);
        return redirect(res, '/planner/backups?succes=1');
      }

      if (pathname === '/planner/backups/onedrive/koppelen' && methode === 'POST') {
        try {
          oneDriveKoppelState = { ...(await startDeviceCodeFlow()), gestartOp: Date.now() };
        } catch (fout) {
          return stuurHtml(
            res,
            400,
            layout({
              titel: 'Back-ups',
              actief: 'backups',
              gebruiker,
              inhoud: pagBackups({
                tabs: beheerTabs('backups'),
                backups: lijstBackups(),
                fout: fout.message,
                oneDriveGeconfigureerd: oneDriveGeconfigureerd(),
                oneDriveGekoppeld: oneDriveGekoppeld(),
              }),
            })
          );
        }
        return redirect(res, '/planner/backups/onedrive/koppelen');
      }

      if (pathname === '/planner/backups/onedrive/koppelen' && methode === 'GET') {
        if (!oneDriveKoppelState) return redirect(res, '/planner/backups');
        return stuurHtml(
          res,
          200,
          layout({ titel: 'OneDrive koppelen', actief: 'backups', gebruiker, inhoud: pagOneDriveKoppelen(oneDriveKoppelState) })
        );
      }

      if (pathname === '/planner/backups/onedrive/koppelen/controleren' && methode === 'POST') {
        if (!oneDriveKoppelState) return redirect(res, '/planner/backups');
        const resultaat = await controleerDeviceCodeFlow(oneDriveKoppelState.deviceCode);
        if (resultaat.status === 'ok') {
          oneDriveKoppelState = null;
          return redirect(res, '/planner/backups?succes=1');
        }
        if (resultaat.status === 'pending') {
          return stuurHtml(
            res,
            200,
            layout({
              titel: 'OneDrive koppelen',
              actief: 'backups',
              gebruiker,
              inhoud: pagOneDriveKoppelen({ ...oneDriveKoppelState, nogNietVoltooid: true }),
            })
          );
        }
        oneDriveKoppelState = null;
        return stuurHtml(
          res,
          400,
          layout({
            titel: 'Back-ups',
            actief: 'backups',
            gebruiker,
            inhoud: pagBackups({
                tabs: beheerTabs('backups'),
              backups: lijstBackups(),
              fout: `Koppelen met OneDrive is mislukt: ${resultaat.bericht}`,
              oneDriveGeconfigureerd: oneDriveGeconfigureerd(),
              oneDriveGekoppeld: oneDriveGekoppeld(),
            }),
          })
        );
      }

      if (pathname === '/planner/backups/onedrive/loskoppelen' && methode === 'POST') {
        oneDriveLoskoppelen();
        oneDriveKoppelState = null;
        return redirect(res, '/planner/backups?succes=1');
      }

      if (pathname === '/planner/voertuigen') {
        if (methode === 'GET') {
          const voertuigen = haalVoertuigenMetAandacht();
          return stuurHtml(res, 200, layout({ titel: 'Voertuigen', actief: 'voertuigen', gebruiker, inhoud: pagVoertuigen({ voertuigen }) }));
        }
      }

      if (methode === 'POST' && pathname === '/planner/voertuigen/nieuw') {
        const v = await leesFormulier(req);
        const voertuigen = haalVoertuigenMetAandacht();
        if (!v.kenteken) {
          return stuurHtml(res, 400, layout({ titel: 'Voertuigen', actief: 'voertuigen', gebruiker, inhoud: pagVoertuigen({ voertuigen, fout: 'Kenteken is verplicht.' }) }));
        }
        try {
          db.prepare('INSERT INTO voertuigen (id, kenteken, omschrijving, kostprijs_per_km) VALUES (?, ?, ?, ?)').run(
            nieuweId(),
            v.kenteken.trim(),
            v.omschrijving || null,
            v.kostprijs_per_km ? Number(v.kostprijs_per_km) : 0
          );
        } catch {
          return stuurHtml(res, 400, layout({ titel: 'Voertuigen', actief: 'voertuigen', gebruiker, inhoud: pagVoertuigen({ voertuigen, fout: 'Dit kenteken bestaat al.' }) }));
        }
        return redirect(res, '/planner/voertuigen');
      }

      const voertuigVerwijderMatch = pathname.match(/^\/planner\/voertuigen\/([^/]+)\/verwijderen$/);
      if (voertuigVerwijderMatch && methode === 'POST') {
        db.prepare('DELETE FROM voertuigen WHERE id = ?').run(voertuigVerwijderMatch[1]);
        return redirect(res, '/planner/voertuigen');
      }

      // ---- Voertuig-detail: bezetting & onderhoud/APK/verzekering-herinneringen ----
      const laadVoertuigDetailData = (voertuigId, van, tot) => {
        const herinneringenRuw = db.prepare('SELECT * FROM voertuig_herinneringen WHERE voertuig_id = ? ORDER BY vervaldatum').all(voertuigId);
        const herinneringen = herinneringenRuw.map((h) => ({ ...h, status: vervaldatumStatus(h.vervaldatum) }));
        const bezetting = haalVoertuigBezetting(voertuigId, van, tot);
        return { herinneringen, bezetting };
      };

      const voertuigDetailMatch = pathname.match(/^\/planner\/voertuigen\/([^/]+)$/);
      if (voertuigDetailMatch && methode === 'GET') {
        const voertuig = db.prepare('SELECT * FROM voertuigen WHERE id = ?').get(voertuigDetailMatch[1]);
        if (!voertuig) return stuurHtml(res, 404, 'Voertuig niet gevonden.');
        const standaard = huidigeMaandBereik();
        const van = url.searchParams.get('van') || standaard.van;
        const tot = url.searchParams.get('tot') || standaard.tot;
        return stuurHtml(
          res,
          200,
          layout({
            titel: voertuig.kenteken,
            actief: 'voertuigen',
            gebruiker,
            inhoud: pagVoertuigDetail({ voertuig, van, tot, ...laadVoertuigDetailData(voertuig.id, van, tot) }),
          })
        );
      }

      const herinneringNieuwMatch = pathname.match(/^\/planner\/voertuigen\/([^/]+)\/herinneringen\/nieuw$/);
      if (herinneringNieuwMatch && methode === 'POST') {
        const voertuigId = herinneringNieuwMatch[1];
        const voertuig = db.prepare('SELECT * FROM voertuigen WHERE id = ?').get(voertuigId);
        if (!voertuig) return stuurHtml(res, 404, 'Voertuig niet gevonden.');
        const v = await leesFormulier(req);
        if (!v.vervaldatum || !Object.keys(HERINNERING_TYPE_LABEL).includes(v.type)) {
          const standaard = huidigeMaandBereik();
          return stuurHtml(
            res,
            400,
            layout({
              titel: voertuig.kenteken,
              actief: 'voertuigen',
              gebruiker,
              inhoud: pagVoertuigDetail({
                voertuig,
                van: standaard.van,
                tot: standaard.tot,
                ...laadVoertuigDetailData(voertuigId, standaard.van, standaard.tot),
                fout: 'Vul een geldig type en vervaldatum in.',
              }),
            })
          );
        }
        db.prepare('INSERT INTO voertuig_herinneringen (id, voertuig_id, type, omschrijving, vervaldatum) VALUES (?, ?, ?, ?, ?)').run(
          nieuweId(),
          voertuigId,
          v.type,
          v.omschrijving || null,
          v.vervaldatum
        );
        return redirect(res, `/planner/voertuigen/${voertuigId}`);
      }

      const herinneringVerwijderMatch = pathname.match(/^\/planner\/voertuigen\/([^/]+)\/herinneringen\/([^/]+)\/verwijderen$/);
      if (herinneringVerwijderMatch && methode === 'POST') {
        db.prepare('DELETE FROM voertuig_herinneringen WHERE id = ?').run(herinneringVerwijderMatch[2]);
        return redirect(res, `/planner/voertuigen/${herinneringVerwijderMatch[1]}`);
      }

      if (pathname === '/planner/klanten' && methode === 'GET') {
        const klanten = haalKlantenMetTariefAantal();
        const soort = ['klant', 'leverancier'].includes(url.searchParams.get('soort')) ? url.searchParams.get('soort') : '';
        return stuurHtml(res, 200, layout({ titel: 'Relaties', actief: 'klanten', gebruiker, inhoud: pagKlanten({ klanten, soort, archief: url.searchParams.get('archief') === '1' }) }));
      }

      // Snel een klant aanmaken vanuit het zoekveld bij "Klant / Opdrachtgever"
      // (recht Bewerken op Relaties, gecontroleerd via de module "relaties").
      const websiteWaarde = (w) => {
        const t = String(w || '').trim().slice(0, 300);
        if (!t) return null;
        const met = /^https?:\/\//i.test(t) ? t : `https://${t}`;
        try {
          const u = new URL(met);
          return ['http:', 'https:'].includes(u.protocol) && u.hostname.includes('.') ? u.toString() : null;
        } catch {
          return null;
        }
      };
      const EU_LANDEN = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK'];
      if (methode === 'POST' && pathname === '/planner/klanten/snel') {
        const v = await leesJson(req).catch(() => ({}));
        const naam = String(v.naam || '').trim().slice(0, 120);
        if (!naam) return stuurJson(res, 400, { fout: 'Vul een naam in.' });
        const bestaand = db.prepare('SELECT id, naam FROM klanten WHERE lower(naam) = lower(?)').get(naam);
        if (bestaand) return stuurJson(res, 200, { id: bestaand.id, naam: bestaand.naam, bestond: true });
        // Belangrijkste bedrijfsgegevens uit het pop-upvenster (alles behalve de naam is optioneel).
        const t = (x, n) => String(x ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) || null;
        const btwNr = normaliseerBtw(v.btw_nummer);
        if (btwNr === null) return stuurJson(res, 400, { fout: 'Ongeldig btw-nummer (bijv. NL123456789B01 of BE0123456789).' });
        const email = t(v.email, 200);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return stuurJson(res, 400, { fout: 'Ongeldig e-mailadres.' });
        const land = (String(v.land || 'NL').trim().toUpperCase().match(/^[A-Z]{2}$/) || ['NL'])[0];
        const id = nieuweId();
        db.prepare(
          `INSERT INTO klanten (id, naam, type, adres, postcode, plaats, land, telefoon, email, factuur_email, btw_nummer, kvk_nummer, taal, btw_regeling, website)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          naam,
          v.type === 'leverancier' ? 'leverancier' : 'klant',
          t(v.adres, 300),
          t(v.postcode, 12),
          t(v.plaats, 80),
          land,
          t(v.telefoon, 40),
          email,
          email,
          btwNr || null,
          t(v.kvk_nummer, 20),
          ['nl', 'de', 'en', 'fr'].includes(v.taal) ? v.taal : 'nl',
          land === 'NL' ? 'nl' : EU_LANDEN.includes(land) ? (btwNr ? 'verlegd' : 'nl') : 'buitenland',
          websiteWaarde(v.website)
        );
        syncBinnenkort();
        logActie(gebruiker, 'Klant aangemaakt', 'klant', id, naam);
        return stuurJson(res, 201, { id, naam });
      }

      if (methode === 'POST' && pathname === '/planner/klanten/nieuw') {
        const v = await leesFormulier(req);
        const klanten = haalKlantenMetTariefAantal();
        if (!v.naam) {
          return stuurHtml(res, 400, layout({ titel: 'Relaties', actief: 'klanten', gebruiker, inhoud: pagKlanten({ klanten, fout: 'Naam is verplicht.' }) }));
        }
        db.prepare('INSERT INTO klanten (id, naam, adres, telefoon, email, type) VALUES (?, ?, ?, ?, ?, ?)').run(
          nieuweId(),
          v.naam.trim(),
          v.adres || null,
          v.telefoon || null,
          v.email || null,
          v.type === 'leverancier' ? 'leverancier' : 'klant'
        );
        syncBinnenkort();
        return redirect(res, '/planner/klanten');
      }

      // Relaties worden (net als in Reeleezee) niet verwijderd maar gearchiveerd.
      const klantArchiefMatch = pathname.match(/^\/planner\/klanten\/([^/]+)\/(archiveren|terughalen|verwijderen)$/);
      if (klantArchiefMatch && methode === 'POST') {
        const k = db.prepare('SELECT * FROM klanten WHERE id = ?').get(klantArchiefMatch[1]);
        if (!k) return stuurHtml(res, 404, 'Relatie niet gevonden.');
        const archiveer = klantArchiefMatch[2] !== 'terughalen';
        db.prepare('UPDATE klanten SET gearchiveerd = ? WHERE id = ?').run(archiveer ? 1 : 0, k.id);
        logActie(gebruiker, archiveer ? 'Relatie gearchiveerd' : 'Relatie teruggehaald', 'klant', k.id, k.naam);
        syncBinnenkort();
        const terug = `/planner/klanten${k.type === 'leverancier' ? '?soort=leverancier' : ''}`;
        return redirect(res, archiveer ? terug : `${terug}${terug.includes('?') ? '&' : '?'}archief=1`);
      }

      // ---- Klant: factuurgegevens opslaan ----
      const klantGegevensMatch = pathname.match(/^\/planner\/klanten\/([^/]+)\/gegevens$/);
      if (klantGegevensMatch && methode === 'POST') {
        const klant = db.prepare('SELECT * FROM klanten WHERE id = ?').get(klantGegevensMatch[1]);
        if (!klant) return stuurHtml(res, 404, 'Klant niet gevonden.');
        const v0 = await leesFormulier(req);
        // Adres in één regel (bijv. van Google): postcode en plaats eruit halen.
        const v = { ...v0, ...adresAangevuld({ adres: String(v0.adres || '').trim(), postcode: String(v0.postcode || '').trim(), plaats: String(v0.plaats || '').trim() }) };
        const t = (x, n) => String(x || '').trim().slice(0, n) || null;
        const naam = t(v.naam, 120);
        if (!naam) return redirect(res, `/planner/klanten/${encodeURIComponent(klant.id)}?fout=naam`);
        const termijn = parseInt(v.betaaltermijn, 10);
        const btwNr = normaliseerBtw(v.btw_nummer);
        if (btwNr === null) return redirect(res, `/planner/klanten/${encodeURIComponent(klant.id)}?fout=btw#factuurgegevens`);
        db.prepare(
          `UPDATE klanten SET naam = ?, tav = ?, adres = ?, postcode = ?, plaats = ?, land = ?, telefoon = ?, email = ?, factuur_email = ?,
             kvk_nummer = ?, btw_nummer = ?, betaaltermijn = ?, btw_regeling = ?, taal = ?, type = ?, website = ? WHERE id = ?`
        ).run(
          naam,
          t(v.tav, 120),
          t(v.adres, 300),
          t(v.postcode, 12),
          t(v.plaats, 80),
          (String(v.land || 'NL').trim().toUpperCase().match(/^[A-Z]{2}$/) || ['NL'])[0],
          t(v.telefoon, 40),
          t(v.email, 200),
          t(v.factuur_email, 300),
          t(v.kvk_nummer, 20),
          btwNr || null,
          Number.isFinite(termijn) && termijn >= 0 && termijn <= 365 ? termijn : null,
          ['nl', 'verlegd', 'buitenland'].includes(v.btw_regeling) ? v.btw_regeling : 'nl',
          ['nl', 'de', 'en', 'fr'].includes(v.taal) ? v.taal : 'nl',
          v.type === 'leverancier' ? 'leverancier' : v.type === 'klant' ? 'klant' : klant.type || 'klant',
          websiteWaarde(v.website),
          klant.id
        );
        syncBinnenkort();
        logActie(gebruiker, 'Klantgegevens gewijzigd', 'klant', klant.id, naam);
        return redirect(res, `/planner/klanten/${encodeURIComponent(klant.id)}?succes=1`);
      }

      // ---- Klant: contactpersonen ----
      const contactMatch = pathname.match(/^\/planner\/klanten\/([^/]+)\/contactpersonen(?:\/([^/]+))?(\/verwijderen)?$/);
      if (contactMatch && methode === 'POST') {
        const klant = db.prepare('SELECT id, naam FROM klanten WHERE id = ?').get(contactMatch[1]);
        if (!klant) return stuurHtml(res, 404, 'Klant niet gevonden.');
        const terugUrl = `/planner/klanten/${encodeURIComponent(klant.id)}`;
        const cid = contactMatch[2];
        if (cid && contactMatch[3]) {
          db.prepare('DELETE FROM klant_contactpersonen WHERE id = ? AND klant_id = ?').run(cid, klant.id);
          logActie(gebruiker, 'Contactpersoon verwijderd', 'klant', klant.id, klant.naam);
          return redirect(res, `${terugUrl}#contactpersonen`);
        }
        const v = await leesFormulier(req);
        const t = (x, n) => String(x || '').trim().slice(0, n) || null;
        const naam = t(v.naam, 120);
        if (!naam) return redirect(res, `${terugUrl}?fout=contact#contactpersonen`);
        const email = t(v.email, 200);
        const waarden = [naam, t(v.functie, 80), t(v.telefoon, 40), email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null];
        if (cid) db.prepare('UPDATE klant_contactpersonen SET naam = ?, functie = ?, telefoon = ?, email = ? WHERE id = ? AND klant_id = ?').run(...waarden, cid, klant.id);
        else db.prepare('INSERT INTO klant_contactpersonen (id, klant_id, naam, functie, telefoon, email) VALUES (?, ?, ?, ?, ?, ?)').run(nieuweId(), klant.id, ...waarden);
        logActie(gebruiker, cid ? 'Contactpersoon gewijzigd' : 'Contactpersoon toegevoegd', 'klant', klant.id, `${klant.naam}: ${naam}`);
        return redirect(res, `${terugUrl}#contactpersonen`);
      }

      // ---- Klant-detail: tariefafspraken beheren ----
      const klantDetailMatch = pathname.match(/^\/planner\/klanten\/([^/]+)$/);
      if (klantDetailMatch && methode === 'GET') {
        const klant = db.prepare('SELECT * FROM klanten WHERE id = ?').get(klantDetailMatch[1]);
        if (!klant) return stuurHtml(res, 404, 'Klant niet gevonden.');
        const tariefafspraken = db.prepare('SELECT * FROM tariefafspraken WHERE klant_id = ? ORDER BY naam').all(klant.id);
        const contactpersonen = db.prepare('SELECT * FROM klant_contactpersonen WHERE klant_id = ? ORDER BY naam').all(klant.id);
        const foutCode = url.searchParams.get('fout');
        return stuurHtml(
          res,
          200,
          layout({
            titel: klant.naam,
            actief: 'klanten',
            gebruiker,
            inhoud: pagKlantDetail({
              klant,
              tariefafspraken,
              contactpersonen,
              bewerkbaar: kan(gebruiker, 'relaties', BEWERKEN),
              magVerwijderen: kan(gebruiker, 'relaties', BEHEER),
              succes: url.searchParams.get('succes') === '1' ? 'Opgeslagen.' : undefined,
              fout:
                foutCode === 'btw'
                  ? 'Ongeldig btw-nummer: gebruik landcode + nummer, bijv. NL123456789B01 of BE0123456789.'
                  : foutCode === 'naam'
                    ? 'Vul een naam in.'
                    : foutCode === 'contact'
                      ? 'Vul de naam van de contactpersoon in.'
                      : undefined,
            }),
          })
        );
      }

      const tariefNieuwMatch = pathname.match(/^\/planner\/klanten\/([^/]+)\/tarieven\/nieuw$/);
      if (tariefNieuwMatch && methode === 'POST') {
        const klantId = tariefNieuwMatch[1];
        const klant = db.prepare('SELECT * FROM klanten WHERE id = ?').get(klantId);
        if (!klant) return stuurHtml(res, 404, 'Klant niet gevonden.');
        const v = await leesFormulier(req);
        const geldigeTypes = ['vast_per_rit', 'per_uur', 'per_km', 'per_uur_en_km', 'per_pallet'];
        if (!v.naam || !geldigeTypes.includes(v.type)) {
          const tariefafspraken = db.prepare('SELECT * FROM tariefafspraken WHERE klant_id = ? ORDER BY naam').all(klantId);
          return stuurHtml(
            res,
            400,
            layout({ titel: klant.naam, actief: 'klanten', gebruiker, inhoud: pagKlantDetail({ klant, tariefafspraken, fout: 'Vul een naam en een geldig type in.' }) })
          );
        }
        const werktype = ['rit_regie', 'rit_vast', 'klant'].includes(v.werktype) ? v.werktype : v.type === 'vast_per_rit' ? 'rit_vast' : 'rit_regie';
        db.prepare(
          `INSERT INTO tariefafspraken (id, klant_id, naam, type, tarief_vast, tarief_per_uur, tarief_per_km, tarief_per_pallet, werktype)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          nieuweId(),
          klantId,
          v.naam.trim(),
          v.type,
          v.tarief_vast ? Number(v.tarief_vast) : null,
          v.tarief_per_uur ? Number(v.tarief_per_uur) : null,
          v.tarief_per_km ? Number(v.tarief_per_km) : null,
          v.tarief_per_pallet ? Number(v.tarief_per_pallet) : null,
          werktype
        );
        return redirect(res, `/planner/klanten/${klantId}`);
      }

      // Tariefafspraak wijzigen (V69): naam, werktype, type, bedragen, actief.
      const tariefBewerkMatch = pathname.match(/^\/planner\/klanten\/([^/]+)\/tarieven\/([^/]+)\/bewerken$/);
      if (tariefBewerkMatch && methode === 'POST') {
        const [, klantId, tariefId] = tariefBewerkMatch;
        const t = db.prepare('SELECT * FROM tariefafspraken WHERE id = ? AND klant_id = ?').get(tariefId, klantId);
        if (!t) return redirect(res, `/planner/klanten/${klantId}`);
        const v = await leesFormulier(req);
        const geldigeTypes = ['vast_per_rit', 'per_uur', 'per_km', 'per_uur_en_km', 'per_pallet'];
        if (!String(v.naam || '').trim() || !geldigeTypes.includes(v.type)) return redirect(res, `/planner/klanten/${klantId}?fout=tarief`);
        const werktype = ['rit_regie', 'rit_vast', 'klant'].includes(v.werktype) ? v.werktype : t.werktype;
        const n = (w) => (w === undefined || w === '' || !Number.isFinite(Number(w)) ? null : Number(w));
        db.prepare(
          'UPDATE tariefafspraken SET naam = ?, werktype = ?, type = ?, tarief_vast = ?, tarief_per_uur = ?, tarief_per_km = ?, tarief_per_pallet = ?, actief = ? WHERE id = ?'
        ).run(
          String(v.naam).trim().slice(0, 120),
          werktype,
          v.type,
          v.type === 'vast_per_rit' ? n(v.tarief_vast) : null,
          ['per_uur', 'per_uur_en_km'].includes(v.type) ? n(v.tarief_per_uur) : null,
          ['per_km', 'per_uur_en_km'].includes(v.type) ? n(v.tarief_per_km) : null,
          v.type === 'per_pallet' ? n(v.tarief_per_pallet) : null,
          v.actief === '1' ? 1 : 0,
          t.id
        );
        logActie(gebruiker, 'Tariefafspraak gewijzigd', 'klant', klantId, String(v.naam).trim());
        return redirect(res, `/planner/klanten/${klantId}#tarieven`);
      }

      const tariefVerwijderMatch = pathname.match(/^\/planner\/klanten\/([^/]+)\/tarieven\/([^/]+)\/verwijderen$/);
      if (tariefVerwijderMatch && methode === 'POST') {
        db.prepare('DELETE FROM tariefafspraken WHERE id = ?').run(tariefVerwijderMatch[2]);
        return redirect(res, `/planner/klanten/${tariefVerwijderMatch[1]}`);
      }

      // V46: chauffeurs aanmaken gaat via Beheer → Gebruikers; de uren staan onder
      // Overzichten & financiën → Uren per chauffeur.
      if (pathname === '/planner/chauffeurs' && methode === 'GET') return redirect(res, '/planner/uren');
      // Urenbeheer (V57): uurkaarten per medewerker per week, zie src/urenbeheer.js.
      if (
        await behandelUrenbeheer(req, res, url, gebruiker, {
          stuurHtml, redirect, leesFormulier, kan, BEWERKEN, vandaagIso, haalOpdrachtenMetDetails, berekenOpdrachtTotalen, herberekenRit, dagOpFactuur,
          kostprijsPerUur: berekenKostprijsPerUur(), wijzigKostenplaats, geldigTariefVoorKlant, actieveTarieven, euro: (b) => `€ ${Number(b || 0).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        })
      )
        return;

      if (methode === 'POST' && pathname === '/planner/chauffeurs/nieuw') {
        const v = await leesFormulier(req);
        const chauffeurs = db.prepare("SELECT * FROM gebruikers WHERE rol = 'chauffeur' AND verwijderd = 0 ORDER BY naam").all();
        if (!v.naam || !v.email) {
          return stuurHtml(res, 400, layout({ titel: 'Chauffeurs', actief: 'chauffeurs', gebruiker, inhoud: pagChauffeurs({ chauffeurs, fout: 'Naam en e-mailadres zijn verplicht.' }) }));
        }
        if (isAdminEmail(v.email) || !/^[^\s@<>"]+@[^\s@<>"']+\.[^\s@<>"']+$/.test(v.email.trim())) {
          return stuurHtml(res, 400, layout({ titel: 'Chauffeurs', actief: 'chauffeurs', gebruiker, inhoud: pagChauffeurs({ chauffeurs, fout: 'Dit e-mailadres kan niet worden gebruikt.' }) }));
        }
        try {
          const id = nieuweId();
          const nieuw = { naam: v.naam.trim(), email: v.email.toLowerCase().trim() };
          // Geen wachtwoord meer: inloggen gaat met e-mailcode + pincode. Het
          // wachtwoordveld krijgt een onbruikbare willekeurige waarde.
          db.prepare("INSERT INTO gebruikers (id, naam, email, wachtwoord_hash, rol) VALUES (?, ?, ?, ?, 'chauffeur')").run(
            id,
            nieuw.naam,
            nieuw.email,
            hashWachtwoord(nieuweId() + nieuweId())
          );
          const rolChauffeur = db.prepare("SELECT id FROM functierollen WHERE sleutel = 'chauffeur'").get();
          if (rolChauffeur) db.prepare('INSERT OR IGNORE INTO gebruiker_rollen (gebruiker_id, rol_id) VALUES (?, ?)').run(id, rolChauffeur.id);
          synchroniseerRolKolom(id);
          logActie(gebruiker, 'Gebruiker aangemaakt', 'gebruiker', id, `${nieuw.naam} <${nieuw.email}> (chauffeur)`);
          await stuurWelkomstmail(nieuw);
          const bijgewerkteChauffeurs = db.prepare("SELECT * FROM gebruikers WHERE rol = 'chauffeur' AND verwijderd = 0 ORDER BY naam").all();
          return stuurHtml(
            res,
            200,
            layout({
              titel: 'Chauffeurs',
              actief: 'chauffeurs',
              gebruiker,
              inhoud: pagChauffeurs({ chauffeurs: bijgewerkteChauffeurs, nieuweInloggegevens: nieuw }),
            })
          );
        } catch {
          return stuurHtml(res, 400, layout({ titel: 'Chauffeurs', actief: 'chauffeurs', gebruiker, inhoud: pagChauffeurs({ chauffeurs, fout: 'Dit e-mailadres bestaat al.' }) }));
        }
      }

      const chauffeurDeactiverenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/deactiveren$/);
      if (chauffeurDeactiverenMatch && methode === 'POST') {
        const c = db.prepare('SELECT * FROM gebruikers WHERE id = ? AND verwijderd = 0').get(chauffeurDeactiverenMatch[1]);
        // Alleen chauffeurs (geen planners of beheerders) via dit scherm.
        if (c && c.id !== gebruiker.id && c.rol === 'chauffeur' && magGebruikerBeheren(gebruiker, c)) {
          db.prepare('UPDATE gebruikers SET actief = ? WHERE id = ?').run(c.actief ? 0 : 1, c.id);
          if (c.actief) meldAlleApparatenAf(c.id); // inactief = direct van al zijn apparaten afgemeld
          logActie(gebruiker, c.actief ? 'Gebruiker uitgeschakeld' : 'Gebruiker geactiveerd', 'gebruiker', c.id, c.naam);
        }
        return redirect(res, '/planner/chauffeurs');
      }

      // Pincode vergeten / telefoon kwijt: alle apparaten van de chauffeur afmelden.
      const chauffeurAfmeldenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/apparaten-afmelden$/);
      if (chauffeurAfmeldenMatch && methode === 'POST') {
        const c = db.prepare('SELECT * FROM gebruikers WHERE id = ? AND verwijderd = 0').get(chauffeurAfmeldenMatch[1]);
        const chauffeurs = db.prepare("SELECT * FROM gebruikers WHERE rol = 'chauffeur' AND verwijderd = 0 ORDER BY naam").all();
        if (!c || c.rol !== 'chauffeur' || !magGebruikerBeheren(gebruiker, c)) {
          return stuurHtml(res, 404, layout({ titel: 'Chauffeurs', actief: 'chauffeurs', gebruiker, inhoud: pagChauffeurs({ chauffeurs, fout: 'Chauffeur niet gevonden.' }) }));
        }
        meldAlleApparatenAf(c.id);
        logActie(gebruiker, 'Apparaten afgemeld', 'gebruiker', c.id, c.naam);
        return stuurHtml(
          res,
          200,
          layout({ titel: 'Chauffeurs', actief: 'chauffeurs', gebruiker, inhoud: pagChauffeurs({ chauffeurs, nieuwWachtwoordVoor: { naam: c.naam, email: c.email } }) })
        );
      }

      // ---- Urenregistratie van een chauffeur bekijken/corrigeren ----
      const plannerUrenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren$/);
      if (plannerUrenMatch && methode === 'GET') {
        const chauffeurId = plannerUrenMatch[1];
        let werkdag = haalWerkdagVanVandaag(chauffeurId);
        werkdag = werkdag ? haalWerkdagMetKlant(werkdag.id) : null;
        const opdrachten = werkdag ? haalOpdrachtenMetDetails(werkdag.id) : [];
        const totalen = berekenWerkdagTotalen(werkdag, opdrachten);
        const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
        const historie = haalWerkdagenHistorie(chauffeurId, 60, werkdag?.id);
        const actiePrefix = `/planner/chauffeurs/${chauffeurId}/uren`;
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Urenbeheer',
            actief: 'chauffeurs',
            gebruiker,
            inhoud: chauffeurKiezerHtml(chauffeurId) + heropenMeldingHtml(url) + pagUrenregistratie({ ritten: rittenKeuze(), tariefafspraken: actieveTarieven(),
              vandaagWerkdag: werkdag,
              vandaagOpdrachten: opdrachten,
              vandaagTotalen: totalen,
              historie,
              klanten,
              actiePrefix,
              opgeslagen: url.searchParams.get('succes') === '1',
              geboekt: (url.searchParams.get('geboekt') || '').slice(0, 300),
            }),
          })
        );
      }

      const plannerUrenNieuwMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren\/nieuw$/);
      if (plannerUrenNieuwMatch && methode === 'GET') {
        const chauffeurId = plannerUrenNieuwMatch[1];
        const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
        const tariefafspraken = db.prepare('SELECT * FROM tariefafspraken WHERE actief = 1 ORDER BY naam').all();
        const actiePrefix = `/planner/chauffeurs/${chauffeurId}/uren`;
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Dag toevoegen',
            actief: 'chauffeurs',
            gebruiker,
            inhoud: pagWerkdagNieuw({ ritten: rittenKeuze(), klanten, tariefafspraken, magTariefZien: true, actiePrefix, terugUrl: actiePrefix }),
          })
        );
      }

      if (plannerUrenNieuwMatch && methode === 'POST') {
        const chauffeurId = plannerUrenNieuwMatch[1];
        const v = await leesFormulier(req);
        if (!v.datum) return redirect(res, `/planner/chauffeurs/${chauffeurId}/uren/nieuw`);
        const id = maakWerkdagCompleetAan(chauffeurId, v, { magTarief: true });
        return redirect(res, `/planner/chauffeurs/${chauffeurId}/uren/${id}?succes=1`);
      }

      // Velden van de dag van VANDAAG bijwerken/verwijderen, vanaf het
      // "vandaag"-blok op de planner-urenpagina (geen werkdag-id in de URL,
      // net als bij de chauffeur - zie de uitleg daar).
      const plannerUrenVandaagBijwerkenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren\/bijwerken$/);
      if (plannerUrenVandaagBijwerkenMatch && methode === 'POST') {
        const chauffeurId = plannerUrenVandaagBijwerkenMatch[1];
        const werkdag = haalWerkdagVanVandaag(chauffeurId);
        const v = await leesFormulier(req);
        if (werkdag && !dagOpFactuur(werkdag.id)) slaVolledigeDagOp(werkdag.id, v, { magTarief: true });
        return redirect(res, `/planner/chauffeurs/${chauffeurId}/uren?succes=1`);
      }

      const plannerUrenVandaagVerwijderenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren\/verwijderen$/);
      if (plannerUrenVandaagVerwijderenMatch && methode === 'POST') {
        const chauffeurId = plannerUrenVandaagVerwijderenMatch[1];
        const werkdag = haalWerkdagVanVandaag(chauffeurId);
        if (werkdag && !dagOpFactuur(werkdag.id)) verwijderWerkdag(werkdag.id);
        return redirect(res, `/planner/chauffeurs/${chauffeurId}/uren`);
      }

      const plannerWerkdagHeropenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren\/([^/]+)\/heropenen$/);
      if (plannerWerkdagHeropenMatch && methode === 'POST') {
        const [, chauffeurId, werkdagId] = plannerWerkdagHeropenMatch;
        const werkdag = haalWerkdagVoorBewerken(werkdagId, chauffeurId);
        const v = await leesFormulier(req);
        const uit = werkdag ? heropenWerkdag(werkdag.id, { ookRit: v.ook_rit === '1' }) : { fout: 'Dag niet gevonden.' };
        if (uit.ok) logActie(gebruiker, 'Dag weer opengezet', 'werkdag', werkdag.id, `${werkdag.datum}${v.ook_rit === '1' ? ' (met rit)' : ''}`);
        return redirect(res, `/planner/chauffeurs/${chauffeurId}/uren/${werkdagId}?${uit.ok ? 'heropend' : 'heropenfout'}=${encodeURIComponent(uit.ok || uit.fout)}`);
      }

      const plannerWerkdagVerwijderenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren\/([^/]+)\/verwijderen$/);
      if (plannerWerkdagVerwijderenMatch && methode === 'POST') {
        const [, chauffeurId, werkdagId] = plannerWerkdagVerwijderenMatch;
        const werkdag = haalWerkdagVoorBewerken(werkdagId, chauffeurId);
        const kaart = werkdag ? uurkaartVoorDag(chauffeurId, werkdag.datum) : null;
        if (werkdag && !dagOpFactuur(werkdag.id)) verwijderWerkdag(werkdag.id);
        return redirect(res, kaart ? `/planner/uren/kaart/${kaart.id}` : `/planner/chauffeurs/${chauffeurId}/uren`);
      }

      const plannerWerkdagBijwerkenMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren\/([^/]+)\/bijwerken$/);
      if (plannerWerkdagBijwerkenMatch && methode === 'POST') {
        const [, chauffeurId, werkdagId] = plannerWerkdagBijwerkenMatch;
        const werkdag = haalWerkdagVoorBewerken(werkdagId, chauffeurId);
        const v = await leesFormulier(req);
        if (werkdag && dagOpFactuur(werkdag.id)) return redirect(res, `/planner/chauffeurs/${chauffeurId}/uren/${werkdagId}`);
        if (werkdag) slaVolledigeDagOp(werkdag.id, v, { magTarief: true });
        return redirect(res, `/planner/chauffeurs/${chauffeurId}/uren/${werkdagId}?succes=1`);
      }

      const plannerWerkdagDetailMatch = pathname.match(/^\/planner\/chauffeurs\/([^/]+)\/uren\/([^/]+)$/);
      if (plannerWerkdagDetailMatch && methode === 'GET') {
        const [, chauffeurId, werkdagId] = plannerWerkdagDetailMatch;
        const werkdag = haalWerkdagVoorBewerken(werkdagId, chauffeurId);
        if (!werkdag) return stuurHtml(res, 404, 'Dag niet gevonden.');
        const opdrachten = haalOpdrachtenMetDetails(werkdag.id);
        const totalen = berekenWerkdagTotalen(werkdag, opdrachten);
        const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
        const tariefafspraken = db.prepare('SELECT * FROM tariefafspraken WHERE actief = 1 ORDER BY naam').all();
        const actiePrefix = `/planner/chauffeurs/${chauffeurId}/uren/${werkdag.id}`;
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Urenbeheer',
            actief: 'chauffeurs',
            gebruiker,
            inhoud: uurkaartKopHtml(chauffeurId, werkdag.datum) + heropenMeldingHtml(url) + pagWerkdagDetail({ ritten: rittenKeuze(),
              werkdag,
              opdrachten,
              totalen,
              klanten,
              tariefafspraken,
              magTariefZien: true,
              actiePrefix,
              terugUrl: `/planner/uren/kaart/${(uurkaartVoorDag(chauffeurId, werkdag.datum) || {}).id || ''}`,
              opgeslagen: url.searchParams.get('succes') === '1',
              bewerkbaar: !dagOpFactuur(werkdag.id),
              vergrendeldTekst: 'Deze dag staat (deels) op een factuur en kan niet meer worden gewijzigd. Crediteer de factuur om hem weer vrij te geven.',
            }),
          })
        );
      }

      // ---- Route automatisch berekenen (gebruikt door het ritformulier) ----
      if (methode === 'POST' && pathname === '/planner/route-berekenen') {
        if (!binnenLimiet('route:' + gebruiker.id, 60, 10 * 60e3)) return stuurJson(res, 429, { fout: 'Te veel berekeningen achter elkaar. Probeer het zo opnieuw.' });
        const { ophaal_adres, aflever_adres } = await leesJson(req);
        try {
          const afstand_km = await berekenAfstandKm(ophaal_adres, aflever_adres);
          return stuurJson(res, 200, { afstand_km });
        } catch (fout) {
          return stuurJson(res, fout.code === 'GEEN_API_KEY' ? 200 : 400, { fout: fout.message });
        }
      }

      // ---- Prijscalculator ----
      const laadPrijscalculatorData = () => ({
        voertuigen: db.prepare('SELECT * FROM voertuigen WHERE actief = 1 ORDER BY kenteken').all(),
        toltarieven: haalToltarieven({ alleenActief: true }),
        margePercentage: haalInstellingen().marge_percentage,
        routeBerekeningActief: routeBerekeningActief(),
        geschiedenis: db.prepare('SELECT * FROM prijsberekeningen ORDER BY aangemaakt_op DESC LIMIT 20').all(),
      });

      if (pathname === '/planner/prijscalculator' && methode === 'GET') {
        return stuurHtml(
          res,
          200,
          layout({ titel: 'Prijscalculator', actief: 'prijscalculator', gebruiker, inhoud: pagPrijscalculator({ ...laadPrijscalculatorData() }) })
        );
      }

      if (pathname === '/planner/prijscalculator' && methode === 'POST') {
        const v = await leesFormulier(req);
        if (!v.afstand_km) {
          return stuurHtml(
            res,
            400,
            layout({
              titel: 'Prijscalculator',
              actief: 'prijscalculator',
              gebruiker,
              inhoud: pagPrijscalculator({
                ...laadPrijscalculatorData(),
                v,
                geselecteerdeTolIds: alleWaarden(v, 'tol_ids'),
                fout: 'Vul minimaal de afstand in.',
              }),
            })
          );
        }
        const resultaat = berekenPrijsOfferte(v);
        db.prepare(
          `INSERT INTO prijsberekeningen (
             id, ophaal_adres, aflever_adres, afstand_km, leeg_km, voertuig_id, kostprijs_per_km,
             tol_omschrijving, tolkosten, adr, adr_percentage, adr_toeslag, koeltransport, koel_percentage, koel_toeslag,
             wachttijd_uren, wachttijd_tarief, wachttijd_toeslag, gemiddelde_snelheid, geschatte_rijtijd_uren,
             geschatte_reisduur_uren, aantal_overnachtingen, vergoeding_per_overnachting, overnachting_toeslag,
             marge_percentage, totale_kostprijs, voorgestelde_klantprijs, opmerkingen
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          nieuweId(),
          v.ophaal_adres || null,
          v.aflever_adres || null,
          Number(v.afstand_km) || 0,
          Number(v.leeg_km) || 0,
          v.voertuig_id || null,
          Number(v.kostprijs_per_km) || 0,
          resultaat.tolOmschrijvingen.join(', ') || null,
          resultaat.tolkosten,
          resultaat.adr ? 1 : 0,
          resultaat.adrPercentage,
          resultaat.adrToeslag,
          resultaat.koel ? 1 : 0,
          resultaat.koelPercentage,
          resultaat.koelToeslag,
          resultaat.wachttijdUren,
          resultaat.wachttijdTarief,
          resultaat.wachttijdToeslag,
          resultaat.gemiddeldeSnelheid,
          resultaat.rijtijdUren,
          resultaat.geschatteReisduurUren,
          resultaat.aantalOvernachtingen,
          resultaat.vergoedingPerOvernachting,
          resultaat.overnachtingToeslag,
          resultaat.margePercentage,
          resultaat.totaleKostprijs,
          resultaat.voorgesteldeKlantprijs,
          v.opmerkingen || null
        );
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Prijscalculator',
            actief: 'prijscalculator',
            gebruiker,
            inhoud: pagPrijscalculator({
              ...laadPrijscalculatorData(),
              v,
              geselecteerdeTolIds: alleWaarden(v, 'tol_ids'),
              resultaat,
            }),
          })
        );
      }

      const berekeningVerwijderMatch = pathname.match(/^\/planner\/prijscalculator\/([^/]+)\/verwijderen$/);
      if (berekeningVerwijderMatch && methode === 'POST') {
        db.prepare('DELETE FROM prijsberekeningen WHERE id = ?').run(berekeningVerwijderMatch[1]);
        return redirect(res, '/planner/prijscalculator');
      }

      // ---- Tarieven: standaard marge + toltarieven ----
      if (pathname === '/planner/tarieven' && methode === 'GET') {
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Tarieven',
            actief: 'tarieven',
            gebruiker,
            inhoud: pagTarieven({
              toltarieven: haalToltarieven(),
              tolLandtarieven: haalTolLandtarieven(),
              margePercentage: haalInstellingen().marge_percentage,
              kostprijsInstellingen: haalInstellingen(),
              kostprijsPerKm: berekenKostprijsPerKm(),
              kostprijsPerUur: berekenKostprijsPerUur(),
              routeBerekeningActief: routeBerekeningActief(),
              emailNotificatiesActief: emailNotificatiesActief(),
            }),
          })
        );
      }

      if (methode === 'POST' && pathname === '/planner/tarieven/marge') {
        const v = await leesFormulier(req);
        const marge = Number(v.marge_percentage);
        if (!Number.isFinite(marge) || marge < 0) {
          return stuurHtml(
            res,
            400,
            layout({
              titel: 'Tarieven',
              actief: 'tarieven',
              gebruiker,
              inhoud: pagTarieven({
                toltarieven: haalToltarieven(),
                tolLandtarieven: haalTolLandtarieven(),
                margePercentage: haalInstellingen().marge_percentage,
                kostprijsInstellingen: haalInstellingen(),
                kostprijsPerKm: berekenKostprijsPerKm(),
                kostprijsPerUur: berekenKostprijsPerUur(),
                routeBerekeningActief: routeBerekeningActief(),
                emailNotificatiesActief: emailNotificatiesActief(),
                fout: 'Vul een geldig percentage in.',
              }),
            })
          );
        }
        db.prepare('UPDATE instellingen SET marge_percentage = ? WHERE id = 1').run(marge);
        return redirect(res, '/planner/tarieven');
      }

      if (methode === 'POST' && pathname === '/planner/tarieven/kostprijs') {
        const v = await leesFormulier(req);
        const velden = [
          'brandstof_per_km',
          'banden_per_km',
          'onderhoud_per_km',
          'afschrijving_per_km',
          'uurloon',
          'verzekering_per_maand',
          'wegenbelasting_per_maand',
          'overige_kosten_per_maand',
          'verwachte_uren_per_maand',
        ];
        const waarden = {};
        let ongeldig = false;
        for (const veld of velden) {
          const getal = Number(v[veld]);
          if (!Number.isFinite(getal) || getal < 0) ongeldig = true;
          waarden[veld] = Number.isFinite(getal) ? getal : 0;
        }
        if (ongeldig) {
          return stuurHtml(
            res,
            400,
            layout({
              titel: 'Tarieven',
              actief: 'tarieven',
              gebruiker,
              inhoud: pagTarieven({
                toltarieven: haalToltarieven(),
                tolLandtarieven: haalTolLandtarieven(),
                margePercentage: haalInstellingen().marge_percentage,
                kostprijsInstellingen: waarden,
                kostprijsPerKm: berekenKostprijsPerKm(waarden),
                kostprijsPerUur: berekenKostprijsPerUur(waarden),
                routeBerekeningActief: routeBerekeningActief(),
                emailNotificatiesActief: emailNotificatiesActief(),
                fout: 'Vul overal een geldig getal (0 of hoger) in.',
              }),
            })
          );
        }
        db.prepare(
          `UPDATE instellingen SET brandstof_per_km = ?, banden_per_km = ?, onderhoud_per_km = ?, afschrijving_per_km = ?,
           uurloon = ?, verzekering_per_maand = ?, wegenbelasting_per_maand = ?, overige_kosten_per_maand = ?, verwachte_uren_per_maand = ?
           WHERE id = 1`
        ).run(
          waarden.brandstof_per_km,
          waarden.banden_per_km,
          waarden.onderhoud_per_km,
          waarden.afschrijving_per_km,
          waarden.uurloon,
          waarden.verzekering_per_maand,
          waarden.wegenbelasting_per_maand,
          waarden.overige_kosten_per_maand,
          waarden.verwachte_uren_per_maand,
        );
        return redirect(res, '/planner/tarieven');
      }

      if (methode === 'POST' && pathname === '/planner/tarieven/tol/nieuw') {
        const v = await leesFormulier(req);
        const bedrag = Number(v.bedrag);
        if (!v.omschrijving || !Number.isFinite(bedrag) || bedrag < 0) {
          return stuurHtml(
            res,
            400,
            layout({
              titel: 'Tarieven',
              actief: 'tarieven',
              gebruiker,
              inhoud: pagTarieven({
                toltarieven: haalToltarieven(),
                tolLandtarieven: haalTolLandtarieven(),
                margePercentage: haalInstellingen().marge_percentage,
                kostprijsInstellingen: haalInstellingen(),
                kostprijsPerKm: berekenKostprijsPerKm(),
                kostprijsPerUur: berekenKostprijsPerUur(),
                routeBerekeningActief: routeBerekeningActief(),
                emailNotificatiesActief: emailNotificatiesActief(),
                fout: 'Vul een omschrijving en een geldig bedrag in.',
              }),
            })
          );
        }
        db.prepare('INSERT INTO toltarieven (id, omschrijving, bedrag) VALUES (?, ?, ?)').run(nieuweId(), v.omschrijving.trim(), bedrag);
        return redirect(res, '/planner/tarieven');
      }

      const tolVerwijderMatch = pathname.match(/^\/planner\/tarieven\/tol\/([^/]+)\/verwijderen$/);
      if (tolVerwijderMatch && methode === 'POST') {
        db.prepare('DELETE FROM toltarieven WHERE id = ?').run(tolVerwijderMatch[1]);
        return redirect(res, '/planner/tarieven');
      }

      // ---- Toltarieven per land (centen per km) ----
      if (methode === 'POST' && pathname === '/planner/tarieven/tolland/nieuw') {
        const v = await leesFormulier(req);
        const centPerKm = Number(v.cent_per_km);
        if (v.land && Number.isFinite(centPerKm) && centPerKm >= 0) {
          db.prepare('INSERT INTO tol_landtarieven (id, land, cent_per_km) VALUES (?, ?, ?)').run(nieuweId(), v.land.trim(), centPerKm);
        }
        return redirect(res, '/planner/tarieven');
      }

      const tolLandVerwijderMatch = pathname.match(/^\/planner\/tarieven\/tolland\/([^/]+)\/verwijderen$/);
      if (tolLandVerwijderMatch && methode === 'POST') {
        db.prepare('DELETE FROM tol_landtarieven WHERE id = ?').run(tolLandVerwijderMatch[1]);
        return redirect(res, '/planner/tarieven');
      }

      // ---- Incidentenoverzicht ----
      // Meldingen & schade zijn uit de app gehaald (V19): oude links gaan naar het wagenpark.
      if (pathname.startsWith('/planner/incidenten')) return redirect(res, '/planner/voertuigen');
      if (pathname === '/planner/incidenten-oud' && methode === 'GET') {
        const statusFilter = url.searchParams.get('status') || '';
        const incidenten = haalIncidentenOverzicht(statusFilter || undefined);
        return stuurHtml(
          res,
          200,
          layout({ titel: 'Incidenten', actief: 'incidenten', gebruiker, inhoud: pagIncidenten({ incidenten, statusFilter }) })
        );
      }

      const incidentStatusMatch = pathname.match(/^\/planner\/incidenten\/([^/]+)\/status$/);
      if (incidentStatusMatch && methode === 'POST') {
        const v = await leesFormulier(req);
        if (['open', 'afgehandeld'].includes(v.status)) {
          db.prepare('UPDATE incidenten SET status = ? WHERE id = ?').run(v.status, incidentStatusMatch[1]);
        }
        return redirect(res, '/planner/incidenten');
      }

      // ---- Financieel overzicht ----
      // V32: Financieel overzicht vervallen (marge per rit staat op de ritpagina,
      // factureren via Facturatie). Oude links gaan naar de ritten.
      if (pathname === '/planner/financieel') return redirect(res, '/rit?tab=afgerond');
      if (pathname === '/planner/financieel-oud' && methode === 'GET') {
        const van = url.searchParams.get('van') || '';
        const tot = url.searchParams.get('tot') || '';
        let query = `
          SELECT r.*, k.naam AS klant_naam
          FROM ritten r
          LEFT JOIN klanten k ON k.id = r.klant_id
          WHERE r.status != 'geannuleerd'
        `;
        const params = [];
        if (van) {
          query += ' AND r.datum >= ?';
          params.push(van);
        }
        if (tot) {
          query += ' AND r.datum <= ?';
          params.push(tot);
        }
        query += ' ORDER BY r.datum DESC, r.aangemaakt_op DESC';
        const ritten = db.prepare(query).all(...params);
        const totalen = ritten.reduce(
          (acc, r) => {
            acc.aantal += 1;
            acc.kostprijs += r.kostprijs || 0;
            acc.klantprijs += r.klantprijs || 0;
            return acc;
          },
          { aantal: 0, kostprijs: 0, klantprijs: 0 }
        );
        totalen.marge = totalen.klantprijs - totalen.kostprijs;
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Financieel overzicht',
            actief: 'financieel',
            gebruiker,
            inhoud: pagFinancieelOverzicht({ ritten, vanDatum: van, totDatum: tot, totalen }),
          })
        );
      }

      // ---- Week-uitdraai (factureerbaar per opdrachtgever) ----
      if (pathname === '/planner/week-uitdraai' && methode === 'GET') {
        const standaard = huidigeWeekBereik();
        const van = url.searchParams.get('van') || standaard.van;
        const tot = url.searchParams.get('tot') || standaard.tot;
        const overzicht = haalWeekUitdraai({ van, tot });
        const perDag = haalOpdrachtenPerDag({ van, tot });
        const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
        return stuurHtml(
          res,
          200,
          layout({ titel: 'Weekoverzicht', actief: 'week-uitdraai', gebruiker, inhoud: pagWeekUitdraai({ overzicht, perDag, van, tot, klanten }) })
        );
      }

      // V32: "Markeer gefactureerd" is vervallen (factureren gaat via Facturatie).
      // Wel terugzetten: dagen die eerder buiten de app om als gefactureerd
      // zijn gemarkeerd, komen weer bij Facturatie → Klaar om te factureren.
      if (pathname === '/planner/week-uitdraai/terugzetten' && methode === 'POST') {
        const v = await leesFormulier(req);
        if (!kan(gebruiker, 'facturatie', BEWERKEN) && !kan(gebruiker, 'planning', BEWERKEN)) return redirect(res, '/planner/week-uitdraai');
        if (v.van && v.tot) {
          const r = db
            .prepare(
              `UPDATE opdrachten SET gefactureerd = 0,
                 factuur_status = CASE WHEN rit_id IS NULL THEN 'vrijgegeven' ELSE 'open' END
               WHERE COALESCE(klant_id, '') = ? AND status = 'afgerond' AND factuur_id IS NULL
                 AND (gefactureerd = 1 OR factuur_status = 'gefactureerd')
                 AND werkdag_id IN (SELECT id FROM werkdagen WHERE datum BETWEEN ? AND ?)`
            )
            .run(String(v.klant_id || ''), v.van, v.tot);
          logActie(gebruiker, 'Markering gefactureerd teruggezet', 'klant', v.klant_id || null, `${r.changes} dag(en), ${v.van} t/m ${v.tot}`);
        }
        return redirect(res, `/planner/week-uitdraai?van=${encodeURIComponent(v.van || '')}&tot=${encodeURIComponent(v.tot || '')}`);
      }
      if (pathname === '/planner/week-uitdraai/gefactureerd' && methode === 'POST') {
        return redirect(res, '/planner/week-uitdraai');
      }

      if (pathname === '/planner/week-uitdraai/csv' && methode === 'GET') {
        const standaard = huidigeWeekBereik();
        const van = url.searchParams.get('van') || standaard.van;
        const tot = url.searchParams.get('tot') || standaard.tot;
        const overzicht = haalWeekUitdraai({ van, tot });
        const regels = ['Opdrachtgever;Tariefafspraak;Datum;Chauffeur;Uren;Km;Pallets;Colli;Te factureren (EUR)'];
        for (const k of overzicht) {
          for (const a of k.afspraken) {
            regels.push(
              [
                csvVeld(k.klant_naam),
                csvVeld(a.tarief_naam || 'Geen tariefafspraak'),
                '',
                '',
                csvGetal(a.uren),
                csvGetal(a.totaalKm),
                csvGetal(a.totaalPallets),
                csvGetal(a.totaalColli),
                csvGetal(a.bedrag),
              ].join(';')
            );
            const detailsGesorteerd = [...(a.details || [])].sort((d1, d2) => d1.datum.localeCompare(d2.datum));
            for (const d of detailsGesorteerd) {
              regels.push(
                ['', '', csvVeld(formatDatumKort(d.datum)), csvVeld(d.chauffeur_naam), csvGetal(d.uren), csvGetal(d.km), '', '', ''].join(';')
              );
            }
          }
          if (k.afspraken.length > 1) {
            regels.push(
              [
                csvVeld(`${k.klant_naam} - totaal`),
                '',
                '',
                '',
                csvGetal(k.uren),
                csvGetal(k.km),
                csvGetal(k.pallets),
                csvGetal(k.colli),
                csvGetal(k.bedrag),
              ].join(';')
            );
          }
        }
        const csvInhoud = '﻿' + regels.join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="week-uitdraai_${van}_${tot}.csv"`,
        });
        res.end(csvInhoud);
        return;
      }

      // ---- Dagstaat (PDF) - te downloaden, filter op periode en/of klant ----
      if (pathname === '/planner/dagstaat.pdf' && methode === 'GET') {
        const standaard = huidigeWeekBereik();
        const van = url.searchParams.get('van') || standaard.van;
        const tot = url.searchParams.get('tot') || standaard.tot;
        const klantId = url.searchParams.get('klant_id') || '';
        const opdrachten = haalOpdrachtenVoorDagstaat({ van, tot, klantId });
        if (!opdrachten.length) {
          return stuurHtml(
            res,
            200,
            layout({
              titel: 'Weekoverzicht',
              actief: 'week-uitdraai',
              gebruiker,
              melding: { type: 'fout', tekst: 'Geen afgeronde ritten gevonden voor deze periode/opdrachtgever.' },
              inhoud: pagWeekUitdraai({
                overzicht: haalWeekUitdraai({ van, tot }),
                perDag: haalOpdrachtenPerDag({ van, tot }),
                van,
                tot,
                klanten: db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all(),
              }),
            })
          );
        }
        const pdfBuffer = genereerDagstaatPdf(opdrachten);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="dagstaat_${van}_${tot}.pdf"`,
          'Content-Length': pdfBuffer.length,
        });
        res.end(pdfBuffer);
        return;
      }
    }

    // ---- Chauffeur-routes (dagelijkse werk-schermen) - toegankelijk voor
    // zowel chauffeurs als de beheerder, want de beheerder registreert hier
    // ook gewoon zijn eigen dag (zie boven: "iedereen mag alles" onder eigen
    // gebruiker.id). Alleen /planner/* hieronder blijft beheerder-only. ----
    if (pathname.startsWith('/chauffeur')) {
      // ---- Beginscherm ----
      if (methode === 'GET' && pathname === '/chauffeur') {
        const datumVandaag = vandaagIso();
        let werkdag = haalWerkdagVanVandaag(gebruiker.id);
        werkdag = werkdag ? haalWerkdagMetKlant(werkdag.id) : null;
        const opdrachtenVandaag = werkdag ? haalOpdrachtenMetDetails(werkdag.id) : [];
        const totalen = berekenWerkdagTotalen(werkdag, opdrachtenVandaag);
        const week = huidigeWeekBereik();

        // Per dag van deze week (ma t/m zo): netto minuten en gereden km.
        const historie = haalWerkdagenHistorie(gebruiker.id, 7, werkdag?.id).filter((h) => h.werkdag.datum >= week.van);
        const perDag = {};
        for (const h of historie) {
          const d = (perDag[h.werkdag.datum] ||= { minuten: 0, km: 0 });
          d.minuten += h.nettoMinuten;
          d.km += h.kmTotaal || 0;
        }
        if (werkdag && werkdag.datum >= week.van) {
          const d = (perDag[werkdag.datum] ||= { minuten: 0, km: 0 });
          d.minuten += totalen.nettoMinuten;
          d.km += totalen.kmTotaal || 0;
        }
        const weekDagen = Array.from({ length: 7 }, (_, i) => {
          const datum = addDagen(week.van, i);
          return { datum, minuten: (perDag[datum] || {}).minuten || 0, km: (perDag[datum] || {}).km || 0, vandaag: datum === datumVandaag };
        });
        const urenDezeWeekMinuten = weekDagen.reduce((s2, d) => s2 + d.minuten, 0);
        const kmDezeWeek = weekDagen.reduce((s2, d) => s2 + d.km, 0);
        const dagenGewerkt = weekDagen.filter((d) => d.minuten > 0).length;

        // Geplande ritten (gepland/onderweg) en openstaande stops uit toegewezen routes.
        const ritten = startbareRitten(gebruiker.id);
        const openTakenOud = db
          .prepare(
            `SELECT t.id, t.type, t.adres, t.tijdvenster_van, t.tijdvenster_tot, t.status, r.datum, k.naam AS klant_naam
             FROM taken t JOIN routes r ON r.id = t.route_id LEFT JOIN klanten k ON k.id = r.klant_id
             WHERE r.chauffeur_id = ? AND t.status != 'afgerond' AND r.datum >= ?
             ORDER BY r.datum, t.volgorde LIMIT 20`
          )
          .all(gebruiker.id, addDagen(datumVandaag, -7));
        const openTaken = openTakenOud.slice(0, 0); // routes/taken van vóór V14 worden niet meer getoond
        const openOpdracht = werkdag && werkdag.status !== 'afgerond' ? haalOpenOpdracht(werkdag.id) : null;
        let openOpdrachtKlant = null;
        if (openOpdracht && openOpdracht.klant_id) {
          const k = db.prepare('SELECT naam FROM klanten WHERE id = ?').get(openOpdracht.klant_id);
          openOpdrachtKlant = k ? k.naam : null;
        }
        if (openOpdracht && openOpdracht.rit_id) {
          const r = db.prepare('SELECT ritnummer FROM ritten WHERE id = ?').get(openOpdracht.rit_id);
          if (r) openOpdracht.rit_nummer = r.ritnummer;
        }

        const uur = Number(huidigeTijd().slice(0, 2));
        const isMaandag = huidigeDagVanWeek() === 1;
        const isVrijdag = huidigeDagVanWeek() === 5;
        const naam = escapeHtml((gebruiker.naam || 'kerel').split(' ')[0]);
        const begroeting =
          werkdag && werkdag.status === 'afgerond'
            ? begroetingEind(naam, totalen.nettoMinuten, isVrijdag)
            : begroetingStart(naam, uur, isMaandag);

        const ongelezenMeldingen = db
          .prepare('SELECT * FROM meldingen WHERE gebruiker_id = ? AND gelezen = 0 ORDER BY aangemaakt_op DESC LIMIT 10')
          .all(gebruiker.id);

        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Mijn dag',
            actief: 'dashboard',
            gebruiker,
            inhoud: rijtijdBannerHtml(werkdag, opdrachtenVandaag) + pagChauffeurDashboard({
              begroeting,
              datumVandaag,
              werkdag,
              totalenVandaag: totalen,
              aantalOpdrachtenVandaag: opdrachtenVandaag.length,
              openOpdracht,
              openOpdrachtKlant,
              weekDagen,
              urenDezeWeekMinuten,
              kmDezeWeek,
              dagenGewerkt,
              ritten,
              openTaken,
              ongelezenMeldingen,
            }),
          })
        );
      }

      // ---- Ritopdrachten ----
      // Pin-knop "huidige locatie": GPS-coördinaten → plaats/adres.
      if (methode === 'GET' && pathname === '/chauffeur/locatie') {
        if (!binnenLimiet('locatie:' + gebruiker.id, 30, 10 * 60e3)) return stuurJson(res, 429, { fout: 'Even geduld, probeer het zo opnieuw.' });
        const lat = Number(url.searchParams.get('lat'));
        const lon = Number(url.searchParams.get('lon'));
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          return stuurJson(res, 400, { fout: 'Ongeldige locatie.' });
        }
        try {
          return stuurJson(res, 200, await plaatsBijCoordinaten(lat, lon));
        } catch (fout) {
          return stuurJson(res, 502, { fout: fout.message || 'Locatie opzoeken mislukt.' });
        }
      }

      if (methode === 'GET' && pathname === '/chauffeur/ritopdrachten') return redirect(res, '/chauffeur/uren');
      if (methode === 'GET' && pathname === '/chauffeur/ritopdrachten-oud') {
        const ritten = haalRittenVoorChauffeur(gebruiker.id).map((r) => {
          if (r.status === 'onderweg') maakStopsEchtIndienNodig(r);
          return { ...r, stops: haalRitStops(r) };
        });
        const tab = url.searchParams.get('tab') === 'gepland' ? 'gepland' : 'actief';
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Ritopdrachten',
            actief: 'ritopdrachten',
            gebruiker,
            inhoud: pagChauffeurRitopdrachten({ ritten, tab, vandaag: vandaagIso() }),
          })
        );
      }

      const statusMatch = pathname.match(/^\/chauffeur\/ritten\/([^/]+)\/status$/);
      if (statusMatch && methode === 'POST') {
        const ritId = statusMatch[1];
        const v = await leesFormulier(req);
        const toegestaneStatussen = ['onderweg', 'afgerond'];
        const rit = db.prepare('SELECT * FROM ritten WHERE id = ? AND chauffeur_id = ?').get(ritId, gebruiker.id);
        // Alleen vooruit: gepland → onderweg → afgerond (geen dubbele klantmails).
        const magOvergang =
          rit &&
          toegestaneStatussen.includes(v.status) &&
          ((v.status === 'onderweg' && rit.status === 'gepland') || (v.status === 'afgerond' && ['gepland', 'onderweg'].includes(rit.status)));
        if (magOvergang) {
          db.prepare("UPDATE ritten SET status = ?, bijgewerkt_op = datetime('now') WHERE id = ?").run(v.status, ritId);
          if (v.status === 'onderweg') {
            maakStopsEchtIndienNodig(rit);
            db.prepare('UPDATE ritten SET gestart_op = COALESCE(gestart_op, ?) WHERE id = ?').run(new Date().toISOString(), ritId);
          }
          if (v.status === 'afgerond') {
            db.prepare("UPDATE rit_stops SET status = 'afgerond', afgerond_op = COALESCE(afgerond_op, ?) WHERE rit_id = ?").run(new Date().toISOString(), ritId);
          }
          const klant = rit.klant_id ? db.prepare('SELECT * FROM klanten WHERE id = ?').get(rit.klant_id) : null;
          if (klant && klant.email) {
            const onderweg = v.status === 'onderweg';
            const onderwerp = onderweg ? `Uw zending is onderweg` : `Uw zending is afgeleverd`;
            const tekst = `Beste ${klant.naam},\n\nUw zending (${rit.ophaal_adres} → ${rit.aflever_adres}) is ${
              onderweg ? 'onderweg.' : 'afgeleverd.'
            }\n\nMet vriendelijke groet,\n${branding.bedrijfsnaam}`;
            stuurKlantEmail({ naar: klant.email, onderwerp, tekst }).catch(() => {});
          }
        }
        return redirect(res, '/chauffeur/ritopdrachten' + (v.status === 'afgerond' ? '' : `#rit-${ritId}`));
      }

      // Eén stop afronden (of weer openzetten) tijdens de rit.
      const stopAfrondMatch = pathname.match(/^\/chauffeur\/ritten\/([^/]+)\/stops\/([^/]+)\/(afronden|heropenen)$/);
      if (stopAfrondMatch && methode === 'POST') {
        const [, ritId, stopId, actie] = stopAfrondMatch;
        const rit = db.prepare('SELECT * FROM ritten WHERE id = ? AND chauffeur_id = ?').get(ritId, gebruiker.id);
        if (rit) {
          if (actie === 'afronden') {
            db.prepare("UPDATE rit_stops SET status = 'afgerond', afgerond_op = ? WHERE id = ? AND rit_id = ?").run(new Date().toISOString(), stopId, ritId);
          } else {
            db.prepare("UPDATE rit_stops SET status = 'open', afgerond_op = NULL WHERE id = ? AND rit_id = ?").run(stopId, ritId);
          }
        }
        return redirect(res, `/chauffeur/ritopdrachten#rit-${ritId}`);
      }

      // ---- Meldingen (incident/schade melden) ----
      if (pathname.startsWith('/chauffeur/meldingen')) return redirect(res, '/chauffeur');
      if (methode === 'GET' && pathname === '/chauffeur/meldingen-oud') {
        const incidenten = db
          .prepare('SELECT * FROM incidenten WHERE chauffeur_id = ? ORDER BY aangemaakt_op DESC LIMIT 30')
          .all(gebruiker.id);
        return stuurHtml(
          res,
          200,
          layout({ titel: 'Meldingen', actief: 'meldingen', gebruiker, inhoud: pagChauffeurMeldingen({ incidenten, fout: url.searchParams.get('fout') === 'bestand' ? UPLOAD_FOUT : '' }) })
        );
      }

      if (methode === 'POST' && pathname === '/chauffeur/meldingen/nieuw') {
        let velden = {};
        let bestanden = [];
        try {
          ({ velden, bestanden } = await leesMultipart(req));
        } catch {
          return redirect(res, '/chauffeur/meldingen');
        }
        if (!velden.omschrijving || !velden.omschrijving.trim()) {
          return redirect(res, '/chauffeur/meldingen');
        }
        let fotoPad = null;
        const fotoBestand = bestanden.find((b) => b.veld === 'foto' && b.data && b.data.length);
        if (fotoBestand) {
          if (!bestandTypeUitInhoud(fotoBestand.data)) return redirect(res, '/chauffeur/meldingen?fout=bestand');
          fotoPad = slaBestandOp(fotoBestand.data, fotoBestand.bestandsnaam);
        }
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        db.prepare('INSERT INTO incidenten (id, werkdag_id, chauffeur_id, omschrijving, foto_bestandsnaam) VALUES (?, ?, ?, ?, ?)').run(
          nieuweId(),
          werkdag ? werkdag.id : null,
          gebruiker.id,
          velden.omschrijving.trim(),
          fotoPad
        );
        return redirect(res, '/chauffeur/meldingen');
      }

      // ---- Notificaties (in-app, aanvullend op push) ----
      const notificatieGelezenMatch = pathname.match(/^\/chauffeur\/notificaties\/([^/]+)\/gelezen$/);
      if (notificatieGelezenMatch && methode === 'POST') {
        db.prepare('UPDATE meldingen SET gelezen = 1 WHERE id = ? AND gebruiker_id = ?').run(notificatieGelezenMatch[1], gebruiker.id);
        return redirect(res, '/chauffeur');
      }

      if (methode === 'POST' && pathname === '/chauffeur/notificaties/alles-gelezen') {
        db.prepare('UPDATE meldingen SET gelezen = 1 WHERE gebruiker_id = ?').run(gebruiker.id);
        return redirect(res, '/chauffeur');
      }

      // ---- Persoonlijk weekoverzicht (chauffeur) ----
      if (methode === 'GET' && pathname === '/chauffeur/weekoverzicht') {
        const standaard = huidigeWeekBereik();
        const van = url.searchParams.get('van') || standaard.van;
        const tot = url.searchParams.get('tot') || standaard.tot;
        const { dagen, totaalUren, totaalKm } = haalOpdrachtenPerDagVoorChauffeur(gebruiker.id, { van, tot });
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Weekoverzicht',
            actief: 'weekoverzicht',
            gebruiker,
            inhoud: pagChauffeurWeekoverzicht({ dagen, totaalUren, totaalKm, van, tot }),
          })
        );
      }

      // ---- Urenregistratie ----
      if (methode === 'GET' && pathname === '/chauffeur/uren') {
        let werkdag = haalWerkdagVanVandaag(gebruiker.id);
        werkdag = werkdag ? haalWerkdagMetKlant(werkdag.id) : null;
        const opdrachten = werkdag ? haalOpdrachtenMetDetails(werkdag.id) : [];
        const totalen = berekenWerkdagTotalen(werkdag, opdrachten);
        const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
        const historie = haalWerkdagenHistorie(gebruiker.id, 14, werkdag?.id);
        const FOUTEN = {
          vergrendeld: 'Deze dag is al gefactureerd en kan niet meer worden gewijzigd. Vraag kantoor om het aan te passen.',
          rit: 'Deze rit kan niet (meer) gestart worden. Kies een andere rit.',
          bezet: `${url.searchParams.get('wie') || 'Een andere chauffeur'} rijdt nu al op deze rit. Er kan maar één chauffeur tegelijk op een rit rijden.`,
          onderweg: `Deze rit is onderweg met ${url.searchParams.get('wie') || 'een andere chauffeur'}. Zolang hij niet is afgerond, kan alleen die chauffeur verder. Moet je hem overnemen? Vraag kantoor om de rit vrij te geven.`,
          km: 'Vul een geldige kilometerstand in (bij het stoppen niet lager dan bij het starten).',
          bezig: `Je rijdt nog op ${url.searchParams.get('wie') || 'een andere rit'}. Je kunt maar op één rit tegelijk rijden: stop die eerst.`,
          klant: 'Kies een klant om de uren op te boeken.',
          omschrijving: 'Vul een omschrijving in.',
          tijden: 'Vul een geldige van- en tot-tijd in (niet gelijk).',
          pauze: 'De pauze is langer dan de gewerkte tijd.',
          datum: 'Deze datum kun je niet (meer) invullen.',
          overlap: 'Deze tijden overlappen met een rit of andere uren op die dag.',
          tarief: 'Kies het tarief voor deze uren.',
          stoptijd: 'De stoptijd ligt vóór je laatste stop. Kies een latere tijd.',
        };
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Urenregistratie',
            actief: 'urenregistratie',
            gebruiker,
            inhoud: heropenMeldingHtml(url) + rijtijdBannerHtml(werkdag, opdrachten) + pagUrenregistratie({ ritten: rittenKeuze(), tariefafspraken: actieveTarieven(),
              vandaagWerkdag: werkdag,
              vandaagOpdrachten: opdrachten,
              vandaagTotalen: totalen,
              historie,
              klanten,
              standaardBeginplaats: haalLaatsteEindplaats(gebruiker.id),
              actiePrefix: '/chauffeur/uren',
              opgeslagen: url.searchParams.get('succes') === '1',
              fout: FOUTEN[url.searchParams.get('fout')] || '',
              kpTab: url.searchParams.get('kp') || 'rit',
              geboekt: (url.searchParams.get('geboekt') || '').slice(0, 300),
              ritStart: {
                ritten: startbareRitten(gebruiker.id, { alles: kan(gebruiker, 'ritbeheer', BEWERKEN) }),
                andereChauffeur: kan(gebruiker, 'ritbeheer', BEWERKEN) ? 0 : aantalRittenAndereChauffeur(gebruiker.id),
                magAanmaken: kan(gebruiker, 'ritbeheer', BEWERKEN),
                gekozen: url.searchParams.get('rit') || '',
                nieuwNummer: (url.searchParams.get('nieuw') || '').replace(/\D/g, '').slice(0, 10),
              },
            }),
          })
        );
      }

      if (methode === 'GET' && pathname === '/chauffeur/uren/nieuw') {
        const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Dag toevoegen',
            actief: 'urenregistratie',
            gebruiker,
            inhoud: pagWerkdagNieuw({ ritten: rittenKeuze(),
              klanten,
              actiePrefix: '/chauffeur/uren',
              terugUrl: '/chauffeur/uren',
              fout: url.searchParams.get('fout') === 'datum' ? `Kies een datum van vandaag of maximaal ${CHAUFFEUR_CORRECTIE_DAGEN} dagen geleden.` : '',
            }),
          })
        );
      }

      if (methode === 'POST' && pathname === '/chauffeur/uren/nieuw') {
        const v = await leesFormulier(req);
        if (!chauffeurMagDatumInvoeren(v.datum)) return redirect(res, '/chauffeur/uren/nieuw?fout=datum');
        const id = maakWerkdagCompleetAan(gebruiker.id, v, { magTarief: false });
        logActie(gebruiker, 'Dag achteraf ingevoerd', 'werkdag', id, v.datum);
        return redirect(res, `/chauffeur/uren/${id}?succes=1`);
      }

      if (methode === 'POST' && pathname === '/chauffeur/uren/dag/starten') {
        if (haalWerkdagVanVandaag(gebruiker.id)) return redirect(res, '/chauffeur/uren');
        const v = await leesFormulier(req);
        if (!v.start_km) return redirect(res, '/chauffeur/uren');
        const datum = vandaagIso();
        const werkdagId = nieuweId();
        db.prepare(`INSERT INTO werkdagen (id, chauffeur_id, datum, start_tijd, status) VALUES (?, ?, ?, ?, 'bezig')`).run(
          werkdagId,
          gebruiker.id,
          datum,
          huidigeTijd()
        );
        maakOpdrachtAan(werkdagId, {
          klant_id: v.klant_id || null,
          start_km: v.start_km,
          start_plaats: v.start_plaats,
        });
        return redirect(res, '/chauffeur/uren');
      }

      // Een lopende opdracht (opdrachtgever-segment) afsluiten: vraagt om de
      // eindkilometerstand, sluit een eventueel nog open stop af.
      if (methode === 'POST' && pathname === '/chauffeur/uren/opdracht/afsluiten') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        const openOpdracht = werkdag ? haalOpenOpdracht(werkdag.id) : null;
        if (openOpdracht) {
          const v = await leesFormulier(req);
          const zonderKm = !openOpdracht.rit_id && (v.eind_km === undefined || v.eind_km === '');
          if (zonderKm || (v.eind_km !== undefined && v.eind_km !== '' && Number.isFinite(Number(v.eind_km)))) {
            if (!zonderKm && openOpdracht.start_km != null && Number(v.eind_km) < openOpdracht.start_km) return redirect(res, '/chauffeur/uren?fout=km');
            // Stopplaats en tijd (V73): leeg = nu. Een latere tijd mag (klant betaalt
            // tot thuis), ook als er intussen al een nieuwe rit loopt.
            const tv = geldigTijdverschil(v.tijdverschil);
            const nuLokaal = lokaleTijd(tv);
            let eindDatum = lokaleDatum(tv);
            let eindTijd = nuLokaal;
            const gekozen = /^\d{2}:\d{2}$/.test(v.stop_tijd || '') ? v.stop_tijd : null;
            if (gekozen) {
              const T = tijdNaarMinuten(gekozen);
              const N = tijdNaarMinuten(nuLokaal);
              const vooruit = (((T - N) % 1440) + 1440) % 1440;
              if (vooruit > 0 && vooruit <= 720) eindDatum = T < N ? addDagen(eindDatum, 1) : eindDatum;
              else if (T > N) eindDatum = addDagen(eindDatum, -1);
              eindTijd = gekozen;
            }
            const eindDag = Math.max(0, Math.round((new Date(`${eindDatum}T12:00:00Z`) - new Date(`${werkdag.datum}T12:00:00Z`)) / 86400000));
            const openRegel = haalOpenDagregel(openOpdracht.id);
            // Niet vóór het laatste moment van dit deel.
            const regelsNu = haalDagregelsVoorOpdracht(openOpdracht.id);
            const tlNu = opdrachtTijdlijn({ ...openOpdracht, eind_tijd: eindTijd, eind_dag: eindDag, eind_tv: tv }, regelsNu);
            const laatste = Math.max(tlNu.start ?? -Infinity, ...tlNu.stops.map((x) => Math.max(x.aankomst ?? -Infinity, x.vertrek ?? -Infinity)));
            if (tlNu.eind != null && tlNu.eind < laatste) return redirect(res, '/chauffeur/uren?fout=stoptijd');
            if (openRegel) {
              // Open stop: vertrek = nu, of de ingevulde stoptijd als die al voorbij is (in de klok van die stop).
              const regelTv = Number(openRegel.tv) || 0;
              const T = gekozen ? tijdNaarMinuten(gekozen) : null;
              const verleden = gekozen && (((T - tijdNaarMinuten(nuLokaal)) % 1440) + 1440) % 1440 > 720;
              const hhmm = (m) => `${String(Math.floor((((m % 1440) + 1440) % 1440) / 60)).padStart(2, '0')}:${String((((m % 1440) + 1440) % 1440) % 60).padStart(2, '0')}`;
              db.prepare('UPDATE dagregels SET tijd_vertrek = ? WHERE id = ?').run(verleden ? hhmm(T - tv + regelTv) : lokaleTijd(regelTv), openRegel.id);
            }
            db.prepare("UPDATE opdrachten SET eind_km = ?, eind_tijd = ?, eind_plaats = ?, eind_dag = ?, eind_tv = ?, status = 'afgerond' WHERE id = ?").run(
              zonderKm ? null : Number(v.eind_km),
              eindTijd,
              (v.eind_plaats || '').trim() || null,
              eindDag,
              tv || null,
              openOpdracht.id
            );
            // Niets meer open op deze dag? Dan is de dag ook klaar.
            if (!haalOpenOpdracht(werkdag.id)) {
              const liters = v.liters_verbruikt !== undefined && v.liters_verbruikt !== '' && Number(v.liters_verbruikt) >= 0 ? Number(v.liters_verbruikt) : null;
              db.prepare(
                "UPDATE werkdagen SET eind_tijd = ?, status = 'afgerond', liters_verbruikt = CASE WHEN ? IS NULL THEN liters_verbruikt ELSE COALESCE(liters_verbruikt, 0) + ? END WHERE id = ?"
              ).run(eindTijd, liters, liters, werkdag.id);
            }
            // Over middernacht gereden? Dan opsplitsen in twee dagen (V47).
            splitsOverMiddernacht(openOpdracht.id);
            if (openOpdracht.rit_id) {
              const pallets = Number(String(v.aantal_pallets ?? '').replace(',', '.'));
              if (v.aantal_pallets !== undefined && v.aantal_pallets !== '' && Number.isFinite(pallets) && pallets >= 0 && pallets <= 100000) {
                db.prepare("UPDATE ritten SET aantal_pallets = ? WHERE id = ? AND prijs_type = 'regie' AND regie_soort = 'pallet' AND factuur_id IS NULL").run(
                  Math.round(pallets * 100) / 100,
                  openOpdracht.rit_id
                );
              }
              const nogBezig = v.klaar === '1' ? rijdtNuOpRit(openOpdracht.rit_id) : null;
              if (v.klaar === '1' && !nogBezig) {
                db.prepare("UPDATE ritten SET status = 'afgerond', afgerond_op = datetime('now') WHERE id = ? AND status IN ('gepland', 'onderweg')").run(openOpdracht.rit_id);
                logActie(gebruiker, 'Rit afgerond', 'rit', openOpdracht.rit_id, '');
              }
              herberekenRit(openOpdracht.rit_id);
              if (nogBezig) return redirect(res, `/rit/${openOpdracht.rit_id}?fout=${encodeURIComponent(`Jouw deel is gestopt, maar de rit is niet afgerond: ${nogBezig.naam || 'een andere chauffeur'} rijdt nog op deze rit.`)}`);
              if (v.klaar === '1') return redirect(res, `/rit/${openOpdracht.rit_id}?ok=${encodeURIComponent('Rit afgerond.')}`);
            }
          }
        }
        return redirect(res, '/chauffeur/uren');
      }

      // Verder met een rit (of een nieuwe rit beginnen): er komt een deel bij
      // op de rit, met de beginplaats en de kilometerstand van nu. Bestaat de
      // dag nog niet, dan wordt hij aangemaakt.
      if (methode === 'POST' && pathname === '/chauffeur/uren/rit/starten') {
        const v = await leesFormulier(req);
        const rit = db
          .prepare(
            `SELECT * FROM ritten WHERE id = ? AND soort IN ('registratie', 'planning') AND status IN ('gepland', 'onderweg') AND factuur_id IS NULL
             AND (? = 1 OR chauffeur_id IS NULL OR chauffeur_id = ?)`
          )
          .get(String(v.rit_id || ''), kan(gebruiker, 'ritbeheer', BEWERKEN) ? 1 : 0, gebruiker.id);
        if (!rit) return redirect(res, '/chauffeur/uren?fout=rit');
        // Maar één chauffeur tegelijk op een rit (V41).
        const rijdtAl = rijdtNuOpRit(rit.id);
        if (rijdtAl && rijdtAl.chauffeur_id !== gebruiker.id) return redirect(res, `/chauffeur/uren?fout=bezet&wie=${encodeURIComponent(rijdtAl.naam || 'een andere chauffeur')}`);
        const eigenaar = ritEigenaar(rit);
        if (eigenaar && eigenaar.id !== gebruiker.id) return redirect(res, `/chauffeur/uren?fout=onderweg&wie=${encodeURIComponent(eigenaar.naam || 'een andere chauffeur')}`);
        // Een open rit uit de oude planning wordt bij het starten een geregistreerde rit.
        if (rit.soort === 'planning') {
          db.prepare("UPDATE ritten SET soort = 'registratie', prijs_type = COALESCE(prijs_type, 'vast') WHERE id = ?").run(rit.id);
        }
        if (v.start_km === undefined || v.start_km === '' || !Number.isFinite(Number(v.start_km))) return redirect(res, `/chauffeur/uren?fout=km&rit=${rit.id}`);
        let werkdag = haalWerkdagVanVandaag(gebruiker.id);
        if (werkdag && haalOpenOpdracht(werkdag.id)) return redirect(res, '/chauffeur/uren?fout=bezig');
        // Nooit op twee ritten tegelijk: nergens een open deel van deze chauffeur.
        const elders = db
          .prepare(
            `SELECT r.ritnummer FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id LEFT JOIN ritten r ON r.id = o.rit_id
             WHERE w.chauffeur_id = ? AND o.status = 'bezig' LIMIT 1`
          )
          .get(gebruiker.id);
        if (elders) return redirect(res, `/chauffeur/uren?fout=bezig&wie=${encodeURIComponent(elders.ritnummer ? `rit ${elders.ritnummer}` : 'een andere rit')}`);
        const nu = huidigeTijd();
        if (!werkdag) {
          const werkdagId = nieuweId();
          db.prepare(`INSERT INTO werkdagen (id, chauffeur_id, datum, start_tijd, status, klant_id) VALUES (?, ?, ?, ?, 'bezig', ?)`).run(
            werkdagId,
            gebruiker.id,
            vandaagIso(),
            nu,
            rit.klant_id || null
          );
          werkdag = { id: werkdagId };
        } else {
          db.prepare("UPDATE werkdagen SET status = 'bezig', eind_tijd = NULL, start_tijd = COALESCE(start_tijd, ?) WHERE id = ?").run(nu, werkdag.id);
        }
        const volgorde = db.prepare('SELECT COALESCE(MAX(volgorde), 0) AS m FROM opdrachten WHERE werkdag_id = ?').get(werkdag.id).m + 1;
        db.prepare(
          `INSERT INTO opdrachten (id, werkdag_id, volgorde, klant_id, rit_id, start_tijd, start_plaats, start_km, status, kostenplaats, start_tv)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'bezig', 'rit', ?)`
        ).run(nieuweId(), werkdag.id, volgorde, rit.klant_id || null, rit.id, lokaleTijd(geldigTijdverschil(v.tijdverschil)), (v.start_plaats || '').trim().slice(0, 200) || null, Number(v.start_km), geldigTijdverschil(v.tijdverschil) || null);
        db.prepare("UPDATE ritten SET status = 'onderweg', chauffeur_id = COALESCE(chauffeur_id, ?), gestart_op = COALESCE(gestart_op, datetime('now')), bijgewerkt_op = datetime('now') WHERE id = ?").run(gebruiker.id, rit.id);
        logActie(gebruiker, 'Rit gestart', 'rit', rit.id, `Rit ${rit.ritnummer}`);
        return redirect(res, '/chauffeur/uren');
      }

      // Uren boeken op een klant of intern (V61): van, tot, pauze, omschrijving,
      // opmerking. Geen stops en geen starten/stoppen. Rit gaat via /rit/starten.
      if (methode === 'POST' && pathname === '/chauffeur/uren/boeken') {
        const v = await leesFormulier(req);
        const uit = boekEenvoudigeUren(gebruiker.id, v, { kantoor: false });
        if (uit.fout) return redirect(res, `/chauffeur/uren?fout=${uit.fout}&kp=${v.kostenplaats === 'intern' ? 'intern' : 'klant'}`);
        logActie(gebruiker, 'Uren geboekt', 'werkdag', uit.werkdagId, uit.label);
        return redirect(res, `/chauffeur/uren?geboekt=${encodeURIComponent(uit.label)}`);
      }

      // Een nieuwe opdracht (andere opdrachtgever) starten binnen de lopende
      // dag - alleen mogelijk als er nu geen opdracht open staat.
      if (methode === 'POST' && pathname === '/chauffeur/uren/opdracht/toevoegen') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        if (werkdag && werkdag.status === 'bezig' && !haalOpenOpdracht(werkdag.id)) {
          const v = await leesFormulier(req);
          maakOpdrachtAan(werkdag.id, { klant_id: v.klant_id, start_km: v.start_km, start_plaats: v.start_plaats });
        }
        return redirect(res, '/chauffeur/uren');
      }

      if (methode === 'POST' && pathname === '/chauffeur/uren/dag/afsluiten') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        if (!werkdag || werkdag.status !== 'bezig') return redirect(res, '/chauffeur/uren');
        if (haalOpenOpdracht(werkdag.id)) return redirect(res, '/chauffeur/uren'); // eerst de lopende opdracht afsluiten
        const v = await leesFormulier(req);
        db.prepare("UPDATE werkdagen SET eind_tijd = ?, liters_verbruikt = ?, status = 'afgerond' WHERE id = ?").run(
          huidigeTijd(),
          v.liters_verbruikt !== undefined && v.liters_verbruikt !== '' ? Number(v.liters_verbruikt) : null,
          werkdag.id
        );
        return redirect(res, '/chauffeur/uren');
      }

      // Velden van de dag van VANDAAG bijwerken/verwijderen (bijv. nadat de dag
      // al is afgesloten): deze heeft geen werkdag-id in de URL (het is altijd
      // "vandaag"), dus dit staat los van de /chauffeur/uren/:id/bijwerken route
      // hieronder die voor een historische dag wordt gebruikt.
      if (methode === 'POST' && pathname === '/chauffeur/uren/bijwerken') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        const v = await leesFormulier(req);
        if (!chauffeurMagDagWijzigen(werkdag)) return redirect(res, '/chauffeur/uren?fout=vergrendeld');
        slaVolledigeDagOp(werkdag.id, v, { magTarief: false });
        logActie(gebruiker, 'Dag gecorrigeerd', 'werkdag', werkdag.id, werkdag.datum);
        return redirect(res, '/chauffeur/uren?succes=1');
      }

      if (methode === 'POST' && pathname === '/chauffeur/uren/verwijderen') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        if (chauffeurMagDagWijzigen(werkdag)) {
          verwijderWerkdag(werkdag.id);
          logActie(gebruiker, 'Dag verwijderd', 'werkdag', werkdag.id, werkdag.datum);
        }
        return redirect(res, '/chauffeur/uren');
      }

      // Aankomst/Vertrek: in plaats van één formulier met aankomst- én
      // vertrektijd tegelijk (moest achteraf worden ingevuld), zijn dit twee
      // losse knoppen. Aankomst legt een nieuwe stop vast met de huidige tijd
      // en de ingevulde gegevens; Vertrek heeft geen invoer nodig en zet
      // alleen de vertrektijd van de op dat moment open stop op nu.
      if (methode === 'POST' && pathname === '/chauffeur/uren/stop/aankomst') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        const openOpdracht = werkdag && werkdag.status === 'bezig' ? haalOpenOpdracht(werkdag.id) : null;
        if (openOpdracht && !haalOpenDagregel(openOpdracht.id)) {
          const v = await leesFormulier(req);
          maakDagregelAan(openOpdracht.id, werkdag.id, {
            plaats: v.plaats,
            activiteit: v.activiteit,
            km_stand: v.km_stand,
            tv: geldigTijdverschil(v.tijdverschil),
          });
        }
        return redirect(res, '/chauffeur/uren');
      }

      if (methode === 'POST' && pathname === '/chauffeur/uren/stop/vertrek') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        const openOpdracht = werkdag && werkdag.status === 'bezig' ? haalOpenOpdracht(werkdag.id) : null;
        const openRegel = openOpdracht ? haalOpenDagregel(openOpdracht.id) : null;
        if (openRegel) {
          db.prepare('UPDATE dagregels SET tijd_vertrek = ? WHERE id = ?').run(lokaleTijd(Number(openRegel.tv) || 0), openRegel.id);
        }
        return redirect(res, '/chauffeur/uren');
      }

      // Een eerdere stop van vandaag corrigeren (bijv. onderweg een fout
      // hersteld) - alleen de eigen, nog lopende dag van vandaag.
      const stopBijwerkenMatch = pathname.match(/^\/chauffeur\/uren\/stop\/([^/]+)\/bijwerken$/);
      if (stopBijwerkenMatch && methode === 'POST') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        const regel = werkdag
          ? db.prepare('SELECT * FROM dagregels WHERE id = ? AND werkdag_id = ?').get(stopBijwerkenMatch[1], werkdag.id)
          : null;
        if (regel && chauffeurMagDagWijzigen(werkdag)) {
          const v = await leesFormulier(req);
          werkDagregelBij(regel.id, {
            plaats: v.plaats,
            activiteit: v.activiteit,
            tijd_aankomst: v.tijd_aankomst,
            tijd_vertrek: v.tijd_vertrek,
            km_stand: v.km_stand,
          });
        }
        return redirect(res, '/chauffeur/uren');
      }

      // Ritnummer/bijzonderheden van vandaag (los formuliertje, raakt niet
      // aan de opdrachten - vandaar een eigen kleine route i.p.v. de grote
      // "hele dag opslaan"-route hierboven).
      if (methode === 'POST' && pathname === '/chauffeur/uren/ritnummer') {
        const werkdag = haalWerkdagVanVandaag(gebruiker.id);
        if (chauffeurMagDagWijzigen(werkdag)) {
          const v = await leesFormulier(req);
          db.prepare('UPDATE werkdagen SET ritnummer = ?, opmerkingen = ? WHERE id = ?').run(
            (v.ritnummer || '').trim() || null,
            (v.opmerkingen || '').trim() || null,
            werkdag.id
          );
        }
        return redirect(res, '/chauffeur/uren');
      }

      const werkdagHeropenMatch = pathname.match(/^\/chauffeur\/uren\/([^/]+)\/heropenen$/);
      if (werkdagHeropenMatch && methode === 'POST') {
        const werkdag = haalWerkdagVoorBewerken(werkdagHeropenMatch[1], gebruiker.id);
        const v = await leesFormulier(req);
        if (!chauffeurMagDagWijzigen(werkdag)) return redirect(res, '/chauffeur/uren?fout=vergrendeld');
        const uit = heropenWerkdag(werkdag.id, { ookRit: v.ook_rit === '1' });
        if (uit.ok) logActie(gebruiker, 'Dag weer opengezet', 'werkdag', werkdag.id, `${werkdag.datum}${v.ook_rit === '1' ? ' (met rit)' : ''}`);
        const doel = werkdag.datum === vandaagIso() || v.ook_rit === '1' ? '/chauffeur/uren' : `/chauffeur/uren/${werkdag.id}`;
        return redirect(res, `${doel}?${uit.ok ? 'heropend' : 'heropenfout'}=${encodeURIComponent(uit.ok || uit.fout)}`);
      }

      const werkdagVerwijderenMatch = pathname.match(/^\/chauffeur\/uren\/([^/]+)\/verwijderen$/);
      if (werkdagVerwijderenMatch && methode === 'POST') {
        const werkdag = haalWerkdagVoorBewerken(werkdagVerwijderenMatch[1], gebruiker.id);
        if (chauffeurMagDagWijzigen(werkdag)) {
          verwijderWerkdag(werkdag.id);
          logActie(gebruiker, 'Dag verwijderd', 'werkdag', werkdag.id, werkdag.datum);
        }
        return redirect(res, '/chauffeur/uren');
      }

      const werkdagBijwerkenMatch = pathname.match(/^\/chauffeur\/uren\/([^/]+)\/bijwerken$/);
      if (werkdagBijwerkenMatch && methode === 'POST') {
        const werkdag = haalWerkdagVoorBewerken(werkdagBijwerkenMatch[1], gebruiker.id);
        const v = await leesFormulier(req);
        if (werkdag && !chauffeurMagDagWijzigen(werkdag)) return redirect(res, `/chauffeur/uren/${werkdag.id}`);
        if (werkdag) {
          slaVolledigeDagOp(werkdag.id, v, { magTarief: false });
          logActie(gebruiker, 'Dag gecorrigeerd', 'werkdag', werkdag.id, werkdag.datum);
        }
        return redirect(
          res,
          werkdag && werkdag.datum === vandaagIso() ? '/chauffeur/uren?succes=1' : `/chauffeur/uren/${werkdagBijwerkenMatch[1]}?succes=1`
        );
      }

      const werkdagDetailMatch = pathname.match(/^\/chauffeur\/uren\/([^/]+)$/);
      if (werkdagDetailMatch && methode === 'GET') {
        const werkdag = haalWerkdagVoorBewerken(werkdagDetailMatch[1], gebruiker.id);
        if (!werkdag) return stuurHtml(res, 404, 'Dag niet gevonden.');
        const opdrachten = haalOpdrachtenMetDetails(werkdag.id);
        const totalen = berekenWerkdagTotalen(werkdag, opdrachten);
        const klanten = db.prepare("SELECT * FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
        return stuurHtml(
          res,
          200,
          layout({
            titel: 'Urenregistratie',
            actief: 'urenregistratie',
            gebruiker,
            inhoud: heropenMeldingHtml(url) + pagWerkdagDetail({ ritten: rittenKeuze(), tariefafspraken: actieveTarieven(),
              werkdag,
              opdrachten,
              totalen,
              klanten,
              magTariefZien: false,
              actiePrefix: `/chauffeur/uren/${werkdag.id}`,
              terugUrl: '/chauffeur/uren',
              bewerkbaar: chauffeurMagDagWijzigen(werkdag),
              opgeslagen: url.searchParams.get('succes') === '1',
            }),
          })
        );
      }

      // ---- Push-abonnement (voor pushmeldingen) ----
      if (methode === 'POST' && pathname === '/chauffeur/push/abonneren') {
        const abonnement = await leesJson(req);
        if (!slaPushAbonnementOp(gebruiker.id, abonnement)) return stuurJson(res, 400, { fout: 'Ongeldig abonnement.' });
        return stuurJson(res, 200, { ok: true });
      }

      if (methode === 'POST' && pathname === '/chauffeur/push/opzeggen') {
        const { endpoint } = await leesJson(req);
        verwijderPushAbonnement(typeof endpoint === 'string' ? endpoint : '', gebruiker.id);
        return stuurJson(res, 200, { ok: true });
      }

      // ---- Taken uitvoeren (laden/lossen, incl. documenten & handtekening) ----
      const taakDetailMatch = pathname.match(/^\/chauffeur\/taken\/([^/]+)$/);
      if (taakDetailMatch && methode === 'GET') {
        const taak = haalTaakVoorChauffeur(taakDetailMatch[1], gebruiker.id);
        if (!taak) return stuurHtml(res, 404, 'Taak niet gevonden.');
        const documenten = db.prepare('SELECT * FROM taak_documenten WHERE taak_id = ? ORDER BY aangemaakt_op').all(taak.id);
        return stuurHtml(res, 200, layout({ titel: 'Taak', actief: 'ritopdrachten', gebruiker, inhoud: pagTaakDetail({ taak, documenten }) }));
      }

      const taakAfrondenMatch = pathname.match(/^\/chauffeur\/taken\/([^/]+)\/afronden$/);
      if (taakAfrondenMatch && methode === 'POST') {
        const taakId = taakAfrondenMatch[1];
        const taak = haalTaakVoorChauffeur(taakId, gebruiker.id);
        if (!taak) return stuurHtml(res, 404, 'Taak niet gevonden.');
        if (taak.status === 'afgerond') return redirect(res, '/chauffeur/ritopdrachten');

        let velden = {};
        let bestanden = [];
        try {
          ({ velden, bestanden } = await leesMultipart(req));
          // Eerst alles controleren, pas daarna iets opslaan.
          for (const b of bestanden) {
            if (b.data && b.data.length && !bestandTypeUitInhoud(b.data)) throw new Error(UPLOAD_FOUT);
          }
        } catch (fout) {
          const documenten = db.prepare('SELECT * FROM taak_documenten WHERE taak_id = ? ORDER BY aangemaakt_op').all(taak.id);
          return stuurHtml(
            res,
            400,
            layout({ titel: 'Taak', actief: 'ritopdrachten', gebruiker, inhoud: pagTaakDetail({ taak, documenten, fout: fout.message }) })
          );
        }

        const TYPE_PER_VELD = { cmr: 'cmr', pakbon: 'pakbon', foto: 'foto_schade' };
        let fotoSchadePad = null;
        for (const bestand of bestanden) {
          const type = TYPE_PER_VELD[bestand.veld];
          if (!type || !bestand.data || !bestand.data.length) continue;
          const pad = slaBestandOp(bestand.data, bestand.bestandsnaam);
          db.prepare('INSERT INTO taak_documenten (id, taak_id, type, bestandsnaam) VALUES (?, ?, ?, ?)').run(nieuweId(), taakId, type, pad);
          if (type === 'foto_schade') fotoSchadePad = pad;
        }
        if (velden.handtekening_data && velden.handtekening_data.startsWith('data:image')) {
          const base64 = velden.handtekening_data.split(',')[1];
          if (base64) {
            let pad = null;
            try {
              pad = slaBestandOp(Buffer.from(base64, 'base64'), 'handtekening.png');
            } catch {
              pad = null;
            }
            if (pad)
            db.prepare('INSERT INTO taak_documenten (id, taak_id, type, bestandsnaam) VALUES (?, ?, ?, ?)').run(
              nieuweId(),
              taakId,
              'handtekening',
              pad
            );
          }
        }
        if ((velden.incident_omschrijving && velden.incident_omschrijving.trim()) || fotoSchadePad) {
          db.prepare('INSERT INTO incidenten (id, taak_id, chauffeur_id, omschrijving, foto_bestandsnaam) VALUES (?, ?, ?, ?, ?)').run(
            nieuweId(),
            taakId,
            gebruiker.id,
            (velden.incident_omschrijving && velden.incident_omschrijving.trim()) || 'Foto schade toegevoegd bij taak, zie bijlage.',
            fotoSchadePad
          );
        }
        // Atomair: alleen de eerste afronding telt (en stuurt de klantmail).
        const afgerondNu = db
          .prepare("UPDATE taken SET status = 'afgerond', afgerond_op = datetime('now'), chauffeur_opmerking = ? WHERE id = ? AND status != 'afgerond'")
          .run(velden.chauffeur_opmerking || null, taakId).changes;
        if (afgerondNu && (taak.type === 'lossen' || taak.type === 'lossenladen') && taak.klant_email) {
          const onderwerp = 'Uw zending is afgeleverd';
          const tekst = `Beste ${taak.klant_naam || 'klant'},\n\nUw zending op adres ${taak.adres} is afgeleverd.\n\nMet vriendelijke groet,\n${branding.bedrijfsnaam}`;
          stuurKlantEmail({ naar: taak.klant_email, onderwerp, tekst }).catch(() => {});
        }
        return redirect(res, '/chauffeur/ritopdrachten');
      }
    }

    stuurHtml(res, 404, layout({ titel: 'Niet gevonden', gebruiker, inhoud: '<h1>Pagina niet gevonden</h1>' }));
  } catch (fout) {
    if (fout && fout.message === 'Body te groot') {
      if (!res.headersSent) stuurHtml(res, 413, '<h1>Te groot</h1><p>Het verzoek is te groot.</p>');
      return;
    }
    console.error('Serverfout:', fout);
    if (!res.headersSent) stuurHtml(res, 500, '<h1>Er ging iets mis</h1><p>Probeer het opnieuw.</p>');
  }
});

// Tegen trage/hangende verbindingen (slowloris): headers binnen 20 s, het hele
// verzoek binnen 10 min (grote back-up-uploads), lege keep-alive na 65 s.
startSyncTimer();
// V117: overtocht telt niet meer als werktijd → opbrengst van open regieritten eenmalig herberekenen.
if (!appInstelling('v117_overtocht')) {
  try {
    for (const r of db.prepare("SELECT id FROM ritten WHERE soort = 'registratie' AND factuur_id IS NULL").all()) herberekenRit(r.id);
  } catch (fout) {
    console.error('[V117] herberekenen mislukt:', fout.message);
  }
  zetAppInstelling('v117_overtocht', new Date().toISOString());
}
// Betaalstatus uit Reeleezee: elk half uur (alleen als de koppeling is ingesteld).
setInterval(
  () =>
    rlzGrootboekSync()
      .then(() => rlzFacturenOphalen({ max: 50 }))
      .then(() => rlzBetaalstatus())
      .catch((fout) => console.error('[Reeleezee-facturen]', fout)),
  30 * 60e3
).unref();
server.headersTimeout = 20_000;
server.requestTimeout = 10 * 60_000;
server.keepAliveTimeout = 65_000;
server.maxHeadersCount = 100;

zorgVoorEersteBeheerder();

startAutomatischeBackups();

server.listen(POORT, () => {
  console.log(`Transport-app draait op http://localhost:${POORT}`);
});

// Rijtijden (V42): elke 2 minuten de lopende ritten nalopen en de chauffeur
// een pushmelding sturen bij 4 uur / 4,5 uur zonder pauze, 9 uur rijtijd of
// 13 uur werkdag. Elke melding één keer per werkdag (pauze: per rijblok).
// Onmogelijke "rijdt nu"-situaties opruimen (V63): een deel met eindtijd is
// klaar, en een chauffeur kan maar op één plek tegelijk rijden — alleen zijn
// nieuwste open deel blijft open.
function herstelOnmogelijkRijden() {
  const geraakt = new Set();
  for (const r of db.prepare("SELECT id, rit_id FROM opdrachten WHERE status = 'bezig' AND eind_tijd IS NOT NULL").all()) {
    db.prepare("UPDATE opdrachten SET status = 'afgerond' WHERE id = ?").run(r.id);
    if (r.rit_id) geraakt.add(r.rit_id);
  }
  const open = db
    .prepare(
      `SELECT o.id, o.rit_id, w.chauffeur_id FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id
       WHERE o.status = 'bezig' ORDER BY w.chauffeur_id, w.datum DESC, o.start_tijd DESC, o.aangemaakt_op DESC`
    )
    .all();
  const gezien = new Set();
  for (const r of open) {
    if (!gezien.has(r.chauffeur_id)) {
      gezien.add(r.chauffeur_id);
      continue;
    }
    db.prepare("UPDATE opdrachten SET status = 'afgerond' WHERE id = ?").run(r.id);
    if (r.rit_id) geraakt.add(r.rit_id);
  }
  for (const ritId of geraakt) herberekenRit(ritId);
  return geraakt.size;
}
try {
  herstelOnmogelijkRijden();
  splitsLopendeOverMiddernacht();
  for (const w of db.prepare("SELECT id FROM werkdagen WHERE status = 'afgerond'").all()) herberekenWerkdagTijden(w.id);
} catch (fout) {
  console.error('Herstel rijdt-nu mislukt:', fout.message);
}

// Lopende delen over middernacht splitsen (V76): loopt een rit nog door na
// 00:00 (NL), dan eindigt het deel om 24:00 op de oude dag en loopt een nieuw
// deel vanaf 00:00 door op de nieuwe dag. Zo staan uren per dag goed op de
// uurkaart, ook terwijl de rit nog loopt. Hergebruikt splitsOverMiddernacht().
function splitsLopendeOverMiddernacht() {
  const vandaag = vandaagIso();
  const lopend = db
    .prepare(
      `SELECT o.*, w.datum AS werkdag_datum FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id
       WHERE o.status = 'bezig' AND w.datum < ? AND o.start_tijd IS NOT NULL AND o.factuur_id IS NULL`
    )
    .all(vandaag);
  let aantal = 0;
  for (const o of lopend) {
    if (o.kostenplaats === 'klant' || o.kostenplaats === 'intern') continue;
    if (dagOpFactuur(o.werkdag_id)) continue;
    const nuTv = Number(o.start_tv) || 0;
    const nuLokaal = lokaleTijd(nuTv);
    const dagen = Math.max(0, Math.round((new Date(`${lokaleDatum(nuTv)}T12:00:00Z`) - new Date(`${o.werkdag_datum}T12:00:00Z`)) / 86400000));
    // Open stop tijdelijk "vertrek = nu", zodat de splitsing hem meeneemt.
    const open = haalOpenDagregel(o.id);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (open) {
        const otv = Number(open.tv) || 0;
        const odag = Math.max(0, Math.round((new Date(`${lokaleDatum(otv)}T12:00:00Z`) - new Date(`${o.werkdag_datum}T12:00:00Z`)) / 86400000));
        db.prepare('UPDATE dagregels SET tijd_vertrek = ?, dag_vertrek = ? WHERE id = ?').run(lokaleTijd(otv), odag, open.id);
      }
      db.prepare("UPDATE opdrachten SET status = 'afgerond', eind_tijd = ?, eind_dag = ?, eind_tv = ? WHERE id = ?").run(nuLokaal, dagen, nuTv || null, o.id);
      const n = splitsOverMiddernacht(o.id);
      // Het laatste deel (met "nu" als einde) loopt gewoon door.
      const keten = [o.id];
      let laatste = o.id;
      if (n > 0) {
        const r = db.prepare('SELECT * FROM opdrachten WHERE id = ?').get(o.id);
        const opvolgers = db
          .prepare(
            `SELECT o2.id FROM opdrachten o2 JOIN werkdagen w2 ON w2.id = o2.werkdag_id
             WHERE o2.rit_id IS ? AND w2.chauffeur_id = (SELECT chauffeur_id FROM werkdagen WHERE id = ?) AND o2.start_tijd = '00:00'
               AND w2.datum > ? AND w2.datum <= ? ORDER BY w2.datum DESC LIMIT 1`
          )
          .get(r.rit_id, o.werkdag_id, o.werkdag_datum, vandaag);
        if (opvolgers) laatste = opvolgers.id;
        keten.push(laatste);
      }
      if (laatste === o.id) {
        // Niet gesplitst (nog niet over middernacht): terugzetten.
        db.prepare("UPDATE opdrachten SET status = 'bezig', eind_tijd = NULL, eind_dag = NULL, eind_tv = NULL WHERE id = ?").run(o.id);
        if (open) db.prepare('UPDATE dagregels SET tijd_vertrek = NULL, dag_vertrek = NULL WHERE id = ?').run(open.id);
      } else {
        db.prepare("UPDATE opdrachten SET status = 'bezig', eind_tijd = NULL, eind_dag = NULL, eind_tv = NULL, eind_km = NULL, eind_plaats = NULL WHERE id = ?").run(laatste);
        // Was er een open stop: de laatste stop van het nieuwe deel weer open zetten.
        if (open) {
          const st = db.prepare('SELECT id FROM dagregels WHERE opdracht_id = ? ORDER BY volgorde DESC LIMIT 1').get(laatste);
          if (st) db.prepare('UPDATE dagregels SET tijd_vertrek = NULL, dag_vertrek = NULL WHERE id = ?').run(st.id);
        }
        const wdNieuw = db.prepare('SELECT werkdag_id FROM opdrachten WHERE id = ?').get(laatste).werkdag_id;
        db.prepare("UPDATE werkdagen SET status = 'bezig', eind_tijd = NULL WHERE id = ?").run(wdNieuw);
        // Oude dag(en) zijn klaar.
        db.prepare(
          `UPDATE werkdagen SET status = 'afgerond' WHERE chauffeur_id = (SELECT chauffeur_id FROM werkdagen WHERE id = ?) AND datum < (SELECT datum FROM werkdagen WHERE id = ?)
             AND status = 'bezig' AND NOT EXISTS (SELECT 1 FROM opdrachten x WHERE x.werkdag_id = werkdagen.id AND x.status = 'bezig')`
        ).run(wdNieuw, wdNieuw);
        aantal++;
      }
      db.exec('COMMIT');
    } catch (fout) {
      db.exec('ROLLBACK');
      console.error('Splitsen lopend deel mislukt:', fout.message);
    }
    if (o.rit_id) herberekenRit(o.rit_id);
  }
  return aantal;
}

function controleerRijtijden() {
  try {
    splitsLopendeOverMiddernacht();
  } catch (fout) {
    console.error('Middernacht-splitsing:', fout.message);
  }
  try {
    const dagen = db
      .prepare("SELECT w.* FROM werkdagen w WHERE w.status = 'bezig' AND EXISTS (SELECT 1 FROM opdrachten o WHERE o.werkdag_id = w.id AND o.status = 'bezig')")
      .all();
    for (const w of dagen) {
      const st = rijtijdStatus(w, haalOpdrachtenMetDetails(w.id), huidigeTijd());
      if (!st) continue;
      for (const m of st.meldingen) {
        const nieuw = db.prepare('INSERT OR IGNORE INTO rijtijd_meldingen (werkdag_id, sleutel) VALUES (?, ?)').run(w.id, m.sleutel).changes;
        if (nieuw) stuurPushNaarGebruiker(w.chauffeur_id, { titel: m.titel, tekst: m.tekst, url: '/chauffeur/uren' }).catch(() => {});
      }
    }
  } catch (fout) {
    console.error('[rijtijden]', fout?.message || fout);
  }
}
setInterval(controleerRijtijden, 2 * 60 * 1000).unref();
startUurkaartPlanner(vandaagIso);

// V47: bestaande afgeronde delen over middernacht eenmalig (bij elke start, idempotent) splitsen.
try {
  let n = 0;
  for (const r of db.prepare("SELECT id FROM opdrachten WHERE status = 'afgerond' AND start_tijd IS NOT NULL AND eind_tijd IS NOT NULL AND factuur_id IS NULL AND gefactureerd = 0").all()) n += splitsOverMiddernacht(r.id);
  if (n) console.log(`[middernacht] ${n} deel/delen over middernacht gesplitst`);
} catch (fout) {
  console.error('[middernacht]', fout?.message || fout);
}
setTimeout(controleerRijtijden, 15 * 1000).unref();

// Melding bovenaan Mijn dag / Ritregistratie als er een rijtijdgrens is bereikt.
function rijtijdBannerHtml(werkdag, opdrachten) {
  if (!werkdag) return '';
  const st = rijtijdStatus(werkdag, opdrachten, huidigeTijd());
  if (!st || !st.meldingen.length) return '';
  return st.meldingen
    .map((m) => `<div class="melding ${m.niveau === 'fout' ? 'melding-fout' : 'melding-waarschuwing'} rijtijd-melding"><b>${escapeHtml(m.titel)}</b> ${escapeHtml(m.tekst)}</div>`)
    .join('');
}

// Netjes afsluiten bij "docker stop" / redeploy via Portainer: eerst de
// database wegschrijven (WAL-checkpoint), dan stoppen.
function afsluiten(signaal) {
  console.log(`[${signaal}] Transport-app wordt afgesloten...`);
  server.close();
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  } catch {
    // al gesloten
  }
  process.exit(0);
}
process.on('SIGTERM', () => afsluiten('SIGTERM'));
process.on('SIGINT', () => afsluiten('SIGINT'));
