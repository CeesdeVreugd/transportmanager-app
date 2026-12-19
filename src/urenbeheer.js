// Urenbeheer (V57): per medewerker per week een uurkaart met kaartnummer.
// - Kaarten worden automatisch aangemaakt op maandag 00:00 (controle elk
//   kwartier; ook achteraf voor weken waarin al gewerkt is).
// - /planner/uren: lijst van alle uurkaarten met filterbalk (kaartnummer,
//   medewerker, week, jaar).
// - /planner/uren/kaart/:id: de urenregels van die week (één regel per
//   geregistreerd deel), met per regel het ritnummer om aan te passen.
import db, { nieuweId } from './db.js';
import { addDagen, weekBereikVanDatum, opdrachtTijdlijn, dubbeleMinuten } from './tijd.js';
import { escapeHtml as e, layout } from './render.js';
import { logActie } from './inloggen.js';
import { kostenplaatsOptiesHtml } from './pages.js';

db.exec(`
CREATE TABLE IF NOT EXISTS uurkaarten (
  id TEXT PRIMARY KEY,
  kaartnummer TEXT NOT NULL UNIQUE,
  gebruiker_id TEXT NOT NULL,
  jaar INTEGER NOT NULL,
  week INTEGER NOT NULL,
  van TEXT NOT NULL,
  tot TEXT NOT NULL,
  aangemaakt_op TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (gebruiker_id, jaar, week)
);
`);

// ISO-week (week 1 = de week met de eerste donderdag van het jaar).
export function isoWeek(datumIso) {
  const d = new Date(`${datumIso}T12:00:00Z`);
  const dag = (d.getUTCDay() + 6) % 7; // 0 = maandag
  d.setUTCDate(d.getUTCDate() - dag + 3); // donderdag van deze week
  const jaar = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(jaar, 0, 4, 12));
  const donderdagWeek1 = new Date(jan4);
  donderdagWeek1.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + 3);
  return { jaar, week: 1 + Math.round((d - donderdagWeek1) / (7 * 86400000)) };
}

// Kaartnummer (V58): doorlopend nummer van 4 cijfers, net als de ritnummers (1001, 1002, ...).
function volgendKaartnummer() {
  const m = db.prepare("SELECT MAX(CAST(kaartnummer AS INTEGER)) AS m FROM uurkaarten WHERE kaartnummer NOT GLOB '*[^0-9]*' AND length(kaartnummer) < 8").get().m;
  return String(Math.max(1000, m || 0) + 1);
}

// Eenmalig (V58): bestaande kaarten (jaar + volgnummer, bijv. 20260001) opnieuw nummeren
// op volgorde van de week (oudste week eerst, per week op naam), vanaf 1001.
function nummerKaartenOpnieuw() {
  const oud = db.prepare("SELECT COUNT(*) AS n FROM uurkaarten WHERE length(kaartnummer) >= 8").get().n;
  if (!oud) return;
  const kaarten = db.prepare('SELECT k.id FROM uurkaarten k LEFT JOIN gebruikers g ON g.id = k.gebruiker_id ORDER BY k.van, g.naam, k.id').all();
  db.exec('BEGIN IMMEDIATE');
  try {
    const tijdelijk = db.prepare("UPDATE uurkaarten SET kaartnummer = 'tmp-' || id WHERE id = ?");
    for (const k of kaarten) tijdelijk.run(k.id);
    const zet = db.prepare('UPDATE uurkaarten SET kaartnummer = ? WHERE id = ?');
    kaarten.forEach((k, i) => zet.run(String(1001 + i), k.id));
    db.exec('COMMIT');
  } catch (fout) {
    db.exec('ROLLBACK');
    throw fout;
  }
}
nummerKaartenOpnieuw();

// Kaart voor deze medewerker en de week van `datum` (aanmaken als die er nog niet is).
export function zorgVoorKaart(gebruikerId, datum) {
  const { jaar, week } = isoWeek(datum);
  const bestaand = db.prepare('SELECT * FROM uurkaarten WHERE gebruiker_id = ? AND jaar = ? AND week = ?').get(gebruikerId, jaar, week);
  if (bestaand) return bestaand;
  const { van, tot } = weekBereikVanDatum(datum);
  const id = nieuweId();
  db.prepare('INSERT OR IGNORE INTO uurkaarten (id, kaartnummer, gebruiker_id, jaar, week, van, tot) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, volgendKaartnummer(), gebruikerId, jaar, week, van, tot);
  return db.prepare('SELECT * FROM uurkaarten WHERE gebruiker_id = ? AND jaar = ? AND week = ?').get(gebruikerId, jaar, week);
}

// Medewerkers voor wie een uurkaart wordt gemaakt: rol chauffeur of iemand die al dagen registreerde.
function medewerkers() {
  return db
    .prepare(
      `SELECT g.id, g.naam FROM gebruikers g WHERE g.verwijderd = 0
       AND (g.rol = 'chauffeur' OR EXISTS (SELECT 1 FROM werkdagen w WHERE w.chauffeur_id = g.id)) ORDER BY g.naam`
    )
    .all();
}

// Deze week voor iedereen een kaart, en kaarten voor eerdere weken met geregistreerde dagen.
export function maakUurkaartenAan(vandaag) {
  // Eerst eerdere weken (oudste eerst), dan deze week: zo lopen de nummers op met de weken mee.
  const zonder = db
    .prepare(
      `SELECT DISTINCT w.chauffeur_id, w.datum FROM werkdagen w LEFT JOIN gebruikers g ON g.id = w.chauffeur_id
       WHERE w.datum <= ? AND NOT EXISTS (SELECT 1 FROM uurkaarten k WHERE k.gebruiker_id = w.chauffeur_id AND w.datum BETWEEN k.van AND k.tot)
       ORDER BY w.datum, g.naam`
    )
    .all(vandaag);
  for (const r of zonder) zorgVoorKaart(r.chauffeur_id, r.datum);
  for (const m of medewerkers()) zorgVoorKaart(m.id, vandaag);
}

const fmtDatum = (iso) => (iso ? iso.split('-').reverse().join('-') : '—');
const DAGEN = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
const dagKort = (iso) => DAGEN[new Date(`${iso}T12:00:00Z`).getUTCDay()];

// Urenregels van een kaart: elk geregistreerd deel van die medewerker in die week.
function urenregels(kaart, h) {
  const dagen = db.prepare('SELECT * FROM werkdagen WHERE chauffeur_id = ? AND datum BETWEEN ? AND ? ORDER BY datum, start_tijd').all(kaart.gebruiker_id, kaart.van, kaart.tot);
  const regels = [];
  for (const w of dagen) {
    for (const o of h.haalOpdrachtenMetDetails(w.id)) {
      const t = o.totalen || h.berekenOpdrachtTotalen(o, o.dagregels || []);
      regels.push({ werkdag: w, o, t });
    }
  }
  return regels;
}

// Naam splitsen voor de lijst: voornaam, achternaam en initialen.
function naamDelen(naam) {
  const delen = String(naam || '').trim().split(/\s+/);
  const voornaam = delen.shift() || '';
  return { voornaam, achternaam: delen.join(' '), init: voornaam ? `${voornaam.split('-').map((x) => x.charAt(0).toUpperCase()).join('.')}.` : '' };
}
// Minuten die dubbel tellen omdat delen van één dag overlappen (V73, klant betaalt tot thuis).
function dubbelOpKaart(regels) {
  const perDag = new Map();
  for (const r of regels) {
    if (!r.o.start_tijd) continue;
    const tl = opdrachtTijdlijn(r.o, r.o.dagregels || []);
    if (!perDag.has(r.werkdag.id)) perDag.set(r.werkdag.id, []);
    perDag.get(r.werkdag.id).push([tl.start, tl.eind != null ? tl.eind : tl.start + ((r.t && r.t.diensttijdMinuten) || 0)]);
  }
  let som = 0;
  for (const lijst of perDag.values()) som += dubbeleMinuten(lijst);
  return som;
}
const urenDec = (min) => (min / 60).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const maandVan = (iso) => Number(String(iso).slice(5, 7));

export async function behandelUrenbeheer(req, res, url, gebruiker, h) {
  const { pathname } = url;
  const methode = req.method;
  if (!pathname.startsWith('/planner/uren')) return false;

  // ---- Lijst ----
  if (pathname === '/planner/uren' && methode === 'GET') {
    // Oude link met ?chauffeur= blijft werken.
    const oud = url.searchParams.get('chauffeur');
    if (oud) return h.redirect(res, `/planner/chauffeurs/${encodeURIComponent(oud)}/uren`), true;
    maakUurkaartenAan(h.vandaagIso());
    const q = {};
    for (const k of ['kaart', 'jaar', 'maand', 'week', 'uren', 'init', 'voornaam', 'naam']) q[k] = String(url.searchParams.get(k) || '').trim().slice(0, 40);
    const alle = db.prepare('SELECT k.*, g.naam FROM uurkaarten k LEFT JOIN gebruikers g ON g.id = k.gebruiker_id ORDER BY k.van DESC, CAST(k.kaartnummer AS INTEGER) DESC LIMIT 2000').all();
    const bevat = (waarde, filter) => !filter || String(waarde).toLowerCase().includes(filter.toLowerCase());
    const kaarten = [];
    for (const k of alle) {
      const n = naamDelen(k.naam);
      const regels = urenregels(k, h);
      const netto = Math.max(0, regels.reduce((t, r) => t + (r.t.nettoMinuten || 0), 0) - dubbelOpKaart(regels));
      const rij = { ...k, ...n, maand: maandVan(k.van), netto, zonderRit: regels.filter((r) => !r.o.kostenplaats).length };
      if (
        bevat(k.kaartnummer, q.kaart) && bevat(k.jaar, q.jaar) && bevat(rij.maand, q.maand) && bevat(k.week, q.week) &&
        bevat(urenDec(netto), q.uren) && bevat(n.init, q.init) && bevat(n.voornaam, q.voornaam) && bevat(n.achternaam, q.naam)
      )
        kaarten.push(rij);
    }
    const totaal = kaarten.reduce((t, k) => t + k.netto, 0);
    const filterVeld = (naam) => `<input form="uren-filter" type="search" name="${naam}" value="${e(q[naam])}" aria-label="Filter">`;
    const rijen = kaarten
      .slice(0, 500)
      .map(
        (k) => `<tr class="klikbaar" data-href="/planner/uren/kaart/${e(k.id)}">
  <td><a href="/planner/uren/kaart/${e(k.id)}"><b>${e(k.kaartnummer)}</b></a></td><td class="num">${k.jaar}</td><td class="num">${k.maand}</td><td class="num">${k.week}</td>
  <td class="num">${urenDec(k.netto)}${k.zonderRit ? ` <span class="badge b-warn" title="${k.zonderRit} regel(s) zonder kostenplaats">!</span>` : ''}</td>
  <td>${e(k.init)}</td><td>${e(k.voornaam)}</td><td>${e(k.achternaam)}</td>
</tr>`
      )
      .join('');
    const inhoud = `<div class="pagehead"><div><h1>Urenbeheer</h1><p>Elke maandag om 00:00 krijgt iedere medewerker een uurkaart voor die week. De regels komen vanzelf uit de urenregistratie.</p></div></div>
<form id="uren-filter" method="get" action="/planner/uren" data-geen-annuleer></form>
<section class="card flush uren-lijst"><div class="card-head uren-kopbalk"><h2>Uurkaarten</h2><div class="actions"><button form="uren-filter" class="btn sm">Filteren</button><a class="btn sm ghost" href="/planner/uren">Filter wissen</a></div></div>
<div class="tablewrap"><table class="table uurkaarten">
<thead>
  <tr><th>Kaartnr</th><th class="num">Jaar</th><th class="num">Maand</th><th class="num">Week</th><th class="num">Uren totaal</th><th>Init.</th><th>Voornaam</th><th>Naam</th></tr>
  <tr class="filterrij"><th>${filterVeld('kaart')}</th><th>${filterVeld('jaar')}</th><th>${filterVeld('maand')}</th><th>${filterVeld('week')}</th><th>${filterVeld('uren')}</th><th>${filterVeld('init')}</th><th>${filterVeld('voornaam')}</th><th>${filterVeld('naam')}</th></tr>
</thead>
<tbody>${rijen || '<tr><td colspan="8" class="empty">Geen uurkaarten gevonden.</td></tr>'}</tbody>
<tfoot><tr><td><b>${kaarten.length}</b> ${kaarten.length === 1 ? 'kaart' : 'kaarten'}</td><td colspan="3"></td><td class="num"><b>${urenDec(totaal)}</b></td><td colspan="3"></td></tr></tfoot>
</table></div></section>`;
    return h.stuurHtml(res, 200, layout({ titel: 'Urenbeheer', actief: 'chauffeurs', gebruiker, inhoud })), true;
  }

  // ---- Eén kaart ----
  const m = pathname.match(/^\/planner\/uren\/kaart\/([^/]+)(\/regel\/([^/]+)(\/tarief)?)?$/);
  if (!m) return false;
  const kaart = db.prepare('SELECT k.*, g.naam FROM uurkaarten k LEFT JOIN gebruikers g ON g.id = k.gebruiker_id WHERE k.id = ?').get(m[1]);
  if (!kaart) return h.stuurHtml(res, 404, 'Uurkaart niet gevonden.'), true;
  const kaartPad = `/planner/uren/kaart/${kaart.id}`;

  // Tarief van een urenregel op een klant (V71): alleen kantoor.
  if (m[3] && m[4] && methode === 'POST') {
    if (!h.kan(gebruiker, 'chauffeurs', h.BEWERKEN)) return h.redirect(res, `${kaartPad}?fout=recht`), true;
    const v = await h.leesFormulier(req);
    const o = db.prepare('SELECT o.*, w.chauffeur_id, w.datum FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.id = ?').get(m[3]);
    if (!o || o.chauffeur_id !== kaart.gebruiker_id || o.datum < kaart.van || o.datum > kaart.tot || o.rit_id) return h.redirect(res, `${kaartPad}?fout=regel`), true;
    if (o.factuur_id || h.dagOpFactuur(o.werkdag_id)) return h.redirect(res, `${kaartPad}?fout=factuur`), true;
    const tarief = h.geldigTariefVoorKlant(String(v.tarief || ''), o.klant_id);
    db.prepare('UPDATE opdrachten SET tariefafspraak_id = ? WHERE id = ?').run(tarief, o.id);
    logActie(gebruiker, 'Tarief urenregel gewijzigd', 'uurkaart', kaart.id, `${kaart.kaartnummer}, ${o.datum}`);
    return h.redirect(res, `${kaartPad}?ok=tarief`), true;
  }
  // Ritnummer van een urenregel wijzigen.
  if (m[3] && methode === 'POST') {
    if (!h.kan(gebruiker, 'chauffeurs', h.BEWERKEN)) return h.redirect(res, `${kaartPad}?fout=recht`), true;
    const v = await h.leesFormulier(req);
    const o = db.prepare('SELECT o.*, w.chauffeur_id, w.datum FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.id = ?').get(m[3]);
    if (!o || o.chauffeur_id !== kaart.gebruiker_id || o.datum < kaart.van || o.datum > kaart.tot) return h.redirect(res, `${kaartPad}?fout=regel`), true;
    if (o.factuur_id || h.dagOpFactuur(o.werkdag_id)) return h.redirect(res, `${kaartPad}?fout=factuur`), true;
    const uit = h.wijzigKostenplaats(o.id, v.kp, { omschrijving: v.omschrijving });
    if (uit.fout) return h.redirect(res, `${kaartPad}?fout=${uit.fout}`), true;
    logActie(gebruiker, 'Kostenplaats urenregel gewijzigd', 'uurkaart', kaart.id, `${kaart.kaartnummer}, ${o.datum}: → ${uit.label}`);
    return h.redirect(res, `${kaartPad}?ok=1`), true;
  }
  if (methode !== 'GET' || m[3]) return false;

  const regels = urenregels(kaart, h);
  const ritten = db
    .prepare(
      `SELECT r.id, r.ritnummer, r.datum, r.factuur_id, COALESCE(k.naam, CASE WHEN r.prijs_type = 'groupage' THEN 'Groupage' END) AS klant FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id
       WHERE r.status != 'geannuleerd' AND (r.factuur_id IS NULL OR r.id IN (SELECT rit_id FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE w.chauffeur_id = ? AND w.datum BETWEEN ? AND ?))
       ORDER BY r.ritnummer DESC LIMIT 400`
    )
    .all(kaart.gebruiker_id, kaart.van, kaart.tot);
  const magWijzigen = h.kan(gebruiker, 'chauffeurs', h.BEWERKEN);
  const klanten = db.prepare("SELECT id, naam, gearchiveerd FROM klanten WHERE COALESCE(type, 'klant') != 'leverancier' ORDER BY naam").all();
  const tarieven = h.actieveTarieven();
  const ritKeuze = (o) =>
    `<select name="kp" data-auto-submit-leeg aria-label="Kostenplaats">${kostenplaatsOptiesHtml(o, { ritten, klanten, ritLabel: (r) => `${r.ritnummer}${r.klant ? ` – ${r.klant}` : ''}` })}</select>`;
  let totaal = 0;
  let totaalKm = 0;
  const dubbel = dubbelOpKaart(regels);
  const ritInfo = (id) => (id ? db.prepare('SELECT * FROM ritten WHERE id = ?').get(id) : null);
  const rijen = regels
    .map(({ werkdag, o, t }) => {
      totaal += t.nettoMinuten || 0;
      totaalKm += t.kmTotaal || 0;
      const opFactuur = o.factuur_id || h.dagOpFactuur(werkdag.id);
      const rit = ritInfo(o.rit_id);
      const eind = o.status === 'bezig' ? 'nu' : o.eind_tijd === '00:00' && (o.start_tijd !== '00:00' || Number(o.eind_dag) > 0) ? '24:00' : o.eind_tijd || '—';
      const intern = o.kostenplaats === 'intern';
      const tarief = !rit && !intern && o.tariefafspraak_id ? db.prepare('SELECT naam, type, tarief_per_uur FROM tariefafspraken WHERE id = ?').get(o.tariefafspraak_id) : null;
      const uursoort = rit
        ? rit.prijs_type === 'regie' ? 'Regie' : rit.prijs_type === 'groupage' ? 'Groupage' : 'Vaste prijs'
        : intern ? 'Intern' : o.kostenplaats === 'klant' ? (tarief ? tarief.naam : 'Uren klant') : '—';
      const tariefFactuur = intern
        ? '<span class="badge">niet facturabel</span>'
        : rit && rit.prijs_type === 'regie' && rit.uurtarief ? h.euro(rit.uurtarief) : tarief && tarief.tarief_per_uur ? h.euro(tarief.tarief_per_uur) : '—';
      const omschrijving = rit ? rit.naam || [rit.ophaal_adres, rit.aflever_adres].filter(Boolean).join(' → ') : o.omschrijving || [o.start_plaats, o.eind_plaats].filter(Boolean).join(' → ');
      return `<tr>
  <td class="col-rit">${
    magWijzigen && !opFactuur
      ? `<form method="post" action="${kaartPad}/regel/${e(o.id)}" class="rit-regel" data-geen-annuleer>${ritKeuze(o)}</form>`
      : rit
        ? `<a href="/rit/${e(rit.id)}">${e(String(rit.ritnummer))}</a>${opFactuur ? ' <span class="badge">gefactureerd</span>' : ''}`
        : intern ? 'Intern' : o.klant_naam ? e(o.klant_naam) : '—'
  }</td>
  <td class="nowrap"><a href="/planner/chauffeurs/${e(kaart.gebruiker_id)}/uren/${e(werkdag.id)}">${dagKort(werkdag.datum)} ${fmtDatum(werkdag.datum)}</a></td>
  <td>${intern ? '—' : e(o.klant_naam || '—')}</td>
  <td>${e(omschrijving || '—')}</td>
  <td>${
    magWijzigen && !opFactuur && !rit && o.kostenplaats === 'klant'
      ? `<form method="post" action="${kaartPad}/regel/${e(o.id)}/tarief" class="rit-regel" data-geen-annuleer><select name="tarief" data-auto-submit-leeg aria-label="Tarief"><option value="">— Kies tarief —</option>${tarieven
          .filter((t) => (!t.klant_id || t.klant_id === o.klant_id) && (!t.werktype || t.werktype === 'klant' || t.id === o.tariefafspraak_id))
          .map((t) => `<option value="${e(t.id)}"${t.id === o.tariefafspraak_id ? ' selected' : ''}>${e(t.naam)}</option>`)
          .join('')}</select></form>`
      : e(uursoort)
  }</td>
  <td class="nowrap">${e(o.start_tijd || '—')}–${e(eind)}</td>
  <td class="num"><b>${urenDec(t.nettoMinuten || 0)}</b></td>
  <td class="num nowrap">${tariefFactuur}</td>
  <td class="num nowrap">${h.kostprijsPerUur ? h.euro(h.kostprijsPerUur) : '—'}</td>
  <td>${e([o.opmerking, werkdag.opmerkingen].filter(Boolean).join(' · '))}</td>
  <td class="num">${t.kmTotaal != null ? t.kmTotaal.toLocaleString('nl-NL') : '—'}</td>
  <td>${rit ? `<a class="btn sm ghost" href="/rit/${e(rit.id)}">Ga naar rit</a>` : ''}</td>
</tr>`;
    })
    .join('');
  const melding = url.searchParams.get('ok')
    ? `<div class="flash ok">${url.searchParams.get('ok') === 'tarief' ? 'Tarief opgeslagen.' : 'Kostenplaats opgeslagen.'}</div>`
    : url.searchParams.get('fout')
      ? `<div class="flash error">${e(
          {
            recht: 'Je mag de uren niet wijzigen.',
            regel: 'Deze urenregel hoort niet bij deze kaart.',
            factuur: 'Deze urenregel staat op een factuur en kan niet meer veranderen.',
            rit: 'Die rit bestaat niet (meer).',
            ritfactuur: 'Die rit staat al op een factuur; daar kan geen urenregel meer bij of af.',
            klant: 'Die klant bestaat niet (meer).',
          }[url.searchParams.get('fout')] || 'Er ging iets mis.'
        )}</div>`
      : '';
  const vorige = db.prepare('SELECT id FROM uurkaarten WHERE gebruiker_id = ? AND van < ? ORDER BY van DESC LIMIT 1').get(kaart.gebruiker_id, kaart.van);
  const volgende = db.prepare('SELECT id FROM uurkaarten WHERE gebruiker_id = ? AND van > ? ORDER BY van LIMIT 1').get(kaart.gebruiker_id, kaart.van);
  totaal = Math.max(0, totaal - dubbel); // overlap één keer tellen (V73)
  const n = naamDelen(kaart.naam);
  const persoon = db.prepare('SELECT email FROM gebruikers WHERE id = ?').get(kaart.gebruiker_id) || {};
  const kv = (k, v) => `<div class="kv-rij"><span>${k}</span><b>${v}</b></div>`;
  const inhoud = `<div class="pagehead"><div><h1>Uurkaart ${e(kaart.kaartnummer)}</h1><p>Urenbeheer</p></div>
  <div class="actions">${vorige ? `<a class="btn sm" href="/planner/uren/kaart/${e(vorige.id)}">← Vorige week</a>` : ''}${volgende ? `<a class="btn sm" href="/planner/uren/kaart/${e(volgende.id)}">Volgende week →</a>` : ''}<a class="btn sm" href="/planner/uren">Alle uurkaarten</a></div></div>
${melding}
<div class="uurkaart-panelen">
  <section class="card"><div class="card-head"><h2>Urenkaart</h2></div>
    ${kv('Kaartnummer', e(kaart.kaartnummer))}${kv('Jaar', kaart.jaar)}${kv('Maand', maandVan(kaart.van))}${kv('Week', kaart.week)}${kv('Periode', `${fmtDatum(kaart.van)} t/m ${fmtDatum(kaart.tot)}`)}
    <div class="kv-rij kv-totaal"><span>Uren totaal</span><b>${urenDec(totaal)}</b></div>${dubbel ? kv('Overlap (niet dubbel geteld)', `${urenDec(dubbel)} u`) : ''}
    ${kv('Km totaal', totaalKm ? totaalKm.toLocaleString('nl-NL') : '—')}
  </section>
  <section class="card"><div class="card-head"><h2>Persoon</h2><a class="btn sm" href="/planner/chauffeurs/${e(kaart.gebruiker_id)}/uren">Urenregistratie</a></div>
    ${kv('Naam', e(n.voornaam))}${kv('Achternaam', e(n.achternaam || '—'))}${kv('Initialen', e(n.init))}${kv('E-mail', e(persoon.email || '—'))}
  </section>
</div>
<section class="card flush"><div class="card-head uren-kopbalk"><h2>Urenregels</h2><span class="small" style="color:#C9D4FF">Kostenplaats (rit, klant of intern) per regel aanpassen in de eerste kolom</span></div>
<div class="tablewrap"><table class="table urenregels">
<thead><tr><th>Kostenplaats</th><th>Datum</th><th>Klant</th><th>Omschrijving</th><th>Uursoort</th><th>Tijd</th><th class="num">Uren</th><th class="num">Tarief factuur</th><th class="num">Tarief kostprijs</th><th>Opmerking</th><th class="num">Km</th><th></th></tr></thead>
<tbody>${rijen || '<tr><td colspan="12" class="empty">Nog geen uren in deze week.</td></tr>'}</tbody>
${regels.length ? `<tfoot><tr><td colspan="6"><b>Totaal</b></td><td class="num"><b>${urenDec(totaal)}</b></td><td colspan="3"></td><td class="num"><b>${totaalKm ? totaalKm.toLocaleString('nl-NL') : '—'}</b></td><td></td></tr></tfoot>` : ''}
</table></div></section>`;
  return h.stuurHtml(res, 200, layout({ titel: `Uurkaart ${kaart.kaartnummer}`, actief: 'chauffeurs', gebruiker, inhoud })), true;
}

// Elke kwartier controleren; op maandag 00:00 (of zodra de app daarna draait)
// krijgt iedereen zijn kaart voor de nieuwe week.
export function startUurkaartPlanner(vandaagIso) {
  const run = () => {
    try {
      maakUurkaartenAan(vandaagIso());
    } catch (fout) {
      console.error('[uurkaarten]', fout?.message || fout);
    }
  };
  setTimeout(run, 5000).unref();
  setInterval(run, 15 * 60 * 1000).unref();
}
export { addDagen };

// Kop boven een dag in Urenbeheer (V61): bij welke uurkaart hoort deze dag,
// met de weg terug naar die kaart (i.p.v. de oude chauffeurkeuze).
export function uurkaartVoorDag(gebruikerId, datum) {
  return zorgVoorKaart(gebruikerId, datum);
}
export function uurkaartKopHtml(gebruikerId, datum) {
  const kaart = uurkaartVoorDag(gebruikerId, datum);
  const g = db.prepare('SELECT naam FROM gebruikers WHERE id = ?').get(gebruikerId) || {};
  if (!kaart) return '';
  return `<nav class="card uurkaart-kop">
  <a class="btn sm" href="/planner/uren/kaart/${e(kaart.id)}">← Terug naar uurkaart</a>
  <div class="uurkaart-kop-tekst"><span class="muted small">Uurkaart</span><b>${e(kaart.kaartnummer)}</b><span>Week ${kaart.week}, ${kaart.jaar}</span><span>${e(g.naam || '')}</span></div>
  <a class="btn sm ghost" href="/planner/uren">Alle uurkaarten</a>
</nav>`;
}
