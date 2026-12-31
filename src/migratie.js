import { DatabaseSync } from 'node:sqlite';
// Overzetten vanaf de oude (online) omgeving naar deze Docker-omgeving.
//
// 1) Database terugzetten: een .db-back-up (gedownload via "Back-ups" in de
//    oude omgeving) wordt gecontroleerd en klaargezet. De app herstart zich
//    daarna zelf (Docker start de container automatisch opnieuw) en wisselt
//    de database bij het opstarten in — zie verwerkHerstelWachtrij() in db.js.
//
// 2) Bestanden ophalen: geüploade CMR's, pakbonnen, foto's en handtekeningen
//    staan niet in de database maar als losse bestanden. Deze functie logt in
//    op de oude omgeving met een planner-account en haalt elk bestand op dat
//    in de database genoemd wordt maar hier nog ontbreekt.
import fs from 'node:fs';
import dns from 'node:dns/promises';
import path from 'node:path';
import db, { HERSTEL_WACHTRIJ_PAD } from './db.js';
import { UPLOADS_DIR, bestandBestaat, bestandPad, bestandTypeUitInhoud } from './opslag.js';

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'binary');

/**
 * Controleert en plaatst een geüploade database in de wachtrij. Gooit een
 * Error met een leesbare melding als het geen geldige back-up is.
 */
export function zetDatabaseKlaarVoorHerstel(buffer) {
  if (!buffer || buffer.length < 1024 || !buffer.subarray(0, 16).equals(SQLITE_HEADER)) {
    throw new Error('Dit is geen geldige database-back-up (verwacht een .db-bestand uit "Back-ups").');
  }
  const tijdelijk = HERSTEL_WACHTRIJ_PAD + '.upload';
  fs.writeFileSync(tijdelijk, buffer, { mode: 0o600 });
  // Inhoudelijk controleren vóór we hem inwisselen: niet beschadigd en het
  // is echt een TransportManager-database.
  let ok = false;
  let controle;
  try {
    controle = new DatabaseSync(tijdelijk, { readOnly: true });
    const integriteit = controle.prepare('PRAGMA integrity_check').get();
    const tabellen = new Set(controle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    ok = Object.values(integriteit || {})[0] === 'ok' && ['gebruikers', 'ritten', 'klanten', 'werkdagen'].every((t) => tabellen.has(t));
  } catch {
    ok = false;
  } finally {
    try {
      controle?.close();
    } catch {
      /* al dicht */
    }
  }
  if (!ok) {
    fs.rmSync(tijdelijk, { force: true });
    throw new Error('Deze database is beschadigd of geen TransportManager-back-up. Er is niets gewijzigd.');
  }
  fs.renameSync(tijdelijk, HERSTEL_WACHTRIJ_PAD);
}

/** Herstart de app kort na het versturen van het antwoord. */
export function herstartBinnenkort() {
  setTimeout(() => {
    console.log('[Herstel] App herstart om de geüploade database in te wisselen...');
    try {
      db.close();
    } catch {
      // al gesloten
    }
    process.exit(0);
  }, 1500);
}

// ---- Bestanden ophalen van de oude omgeving (draait op de achtergrond) ----

let ophaalStatus = null; // { bezig, totaal, opgehaald, overgeslagen, mislukt, melding, klaarOp }

export function bestandenOphaalStatus() {
  return ophaalStatus;
}

function benodigdeBestanden() {
  const namen = new Set();
  for (const r of db.prepare('SELECT bestandsnaam AS n FROM taak_documenten WHERE bestandsnaam IS NOT NULL').all()) namen.add(r.n);
  for (const r of db.prepare('SELECT foto_bestandsnaam AS n FROM incidenten WHERE foto_bestandsnaam IS NOT NULL').all()) namen.add(r.n);
  return [...namen].filter((n) => n && n.trim());
}

export function aantalOntbrekendeBestanden() {
  try {
    return benodigdeBestanden().filter((n) => !bestandBestaat(n)).length;
  } catch {
    return 0;
  }
}

async function logInOpOudeOmgeving(basisUrl, email, wachtwoord) {
  const antwoord = await fetch(basisUrl + '/inloggen', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, wachtwoord }).toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  const cookies = typeof antwoord.headers.getSetCookie === 'function' ? antwoord.headers.getSetCookie() : [];
  const sessie = cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('sessie=') && c.length > 'sessie='.length);
  if (!sessie) {
    throw new Error('Inloggen op de oude omgeving is mislukt. Controleer het adres, e-mailadres en wachtwoord (planner-account).');
  }
  return sessie;
}

function isPriveAdres(ip) {
  const v4 = ip.replace(/^::ffff:/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) {
    const [a, b] = v4.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}

export function startBestandenOphalen({ url, email, wachtwoord }) {
  if (ophaalStatus && ophaalStatus.bezig) {
    throw new Error('Er loopt al een ophaalactie.');
  }
  let basisUrl = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(basisUrl)) basisUrl = 'https://' + basisUrl;
  let u;
  try {
    u = new URL(basisUrl);
  } catch {
    throw new Error('Ongeldig adres van de oude omgeving.');
  }
  // Alleen een openbaar https-adres (geen interne servers of IP-adressen).
  const host = u.hostname.toLowerCase();
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    !host.includes('.') ||
    /^[\d.]+$/.test(host) ||
    host.includes(':') ||
    /(^|\.)(localhost|local|internal|lan|home|docker)$/.test(host)
  ) {
    throw new Error('Gebruik het openbare https-adres van de oude omgeving.');
  }
  basisUrl = u.origin;

  ophaalStatus = { bezig: true, totaal: 0, opgehaald: 0, overgeslagen: 0, mislukt: 0, melding: 'Bezig met inloggen…', klaarOp: null };

  (async () => {
    try {
      // De naam mag niet naar een intern/privé adres wijzen (bijv. via DNS-trucs).
      const adressen = await dns.lookup(host, { all: true });
      if (!adressen.length || adressen.some((a) => isPriveAdres(a.address))) {
        throw new Error('Gebruik het openbare https-adres van de oude omgeving.');
      }
      const sessie = await logInOpOudeOmgeving(basisUrl, (email || '').trim(), wachtwoord || '');
      const namen = benodigdeBestanden();
      ophaalStatus.totaal = namen.length;
      ophaalStatus.melding = 'Bestanden ophalen…';
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });

      for (const naam of namen) {
        try {
          if (bestandBestaat(naam)) {
            ophaalStatus.overgeslagen++;
            continue;
          }
          const doel = bestandPad(naam); // controleert ook dat het pad binnen de uploadmap blijft
          const antwoord = await fetch(`${basisUrl}/bestanden/${encodeURIComponent(naam)}`, {
            headers: { Cookie: sessie },
            redirect: 'manual',
            signal: AbortSignal.timeout(30000),
          });
          const lengte = Number(antwoord.headers.get('content-length') || 0);
          if (antwoord.status !== 200 || lengte > 25 * 1024 * 1024) {
            ophaalStatus.mislukt++;
            continue;
          }
          const data = Buffer.from(await antwoord.arrayBuffer());
          if (data.length > 25 * 1024 * 1024 || !bestandTypeUitInhoud(data)) {
            ophaalStatus.mislukt++;
            continue;
          }
          fs.mkdirSync(path.dirname(doel), { recursive: true });
          fs.writeFileSync(doel + '.deel', data);
          fs.renameSync(doel + '.deel', doel);
          ophaalStatus.opgehaald++;
        } catch {
          ophaalStatus.mislukt++;
        }
      }
      ophaalStatus.melding = 'Klaar.';
    } catch (fout) {
      // Geen technische details tonen (zou interne netwerkinfo kunnen lekken).
      ophaalStatus.melding = /^(Inloggen op de oude omgeving|Gebruik het openbare)/.test(fout.message) ? fout.message : 'Ophalen is mislukt. Controleer het adres en probeer het opnieuw.';
      ophaalStatus.fout = true;
    } finally {
      ophaalStatus.bezig = false;
      ophaalStatus.klaarOp = new Date();
    }
  })();
}
