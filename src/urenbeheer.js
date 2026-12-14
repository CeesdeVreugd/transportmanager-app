// Urenbeheer (V57): per medewerker per week een uurkaart met kaartnummer.
// - Kaarten worden automatisch aangemaakt op maandag 00:00 (controle elk
//   kwartier; ook achteraf voor weken waarin al gewerkt is).
// - /planner/uren: lijst van alle uurkaarten met filterbalk (kaartnummer,
//   medewerker, week, jaar).
// - /planner/uren/kaart/:id: de urenregels van die week (één regel per
//   geregistreerd deel), met per regel het ritnummer om aan te passen.
import db, { nieuweId } from './db.js';
import { addDagen, weekBereikVanDatum } from './tijd.js';
import { escapeHtml as e, layout } from './render.js';
import { logActie } from './inloggen.js';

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

function volgendKaartnummer(jaar) {
  const laatste = db.prepare("SELECT kaartnummer FROM uurkaarten WHERE kaartnummer LIKE ? ORDER BY kaartnummer DESC LIMIT 1").get(`${jaar}%`);
  const n = laatste ? Number(String(laatste.kaartnummer).slice(4)) + 1 : 1;
  return `${jaar}${String(n).padStart(4, '0')}`;
}

// Kaart voor deze medewerker en de week van `datum` (aanmaken als die er nog niet is).
export function zorgVoorKaart(gebruikerId, datum) {
  const { jaar, week } = isoWeek(datum);
  const bestaand = db.prepare('SELECT * FROM uurkaarten WHERE gebruiker_id = ? AND jaar = ? AND week = ?').get(gebruikerId, jaar, week);
  if (bestaand) return bestaand;
  const { van, tot } = weekBereikVanDatum(datum);
  const id = nieuweId();
  db.prepare('INSERT OR IGNORE INTO uurkaarten (id, kaartnummer, gebruiker_id, jaar, week, van, tot) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, volgendKaartnummer(jaar), gebruikerId, jaar, week, van, tot);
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
  for (const m of medewerkers()) zorgVoorKaart(m.id, vandaag);
  const zonder = db
    .prepare(
      `SELECT DISTINCT w.chauffeur_id, w.datum FROM werkdagen w
       WHERE NOT EXISTS (SELECT 1 FROM uurkaarten k WHERE k.gebruiker_id = w.chauffeur_id AND w.datum BETWEEN k.van AND k.tot)`
    )
    .all();
  for (const r of zonder) zorgVoorKaart(r.chauffeur_id, r.datum);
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
    const alle = db.prepare('SELECT k.*, g.naam FROM uurkaarten k LEFT JOIN gebruikers g ON g.id = k.gebruiker_id ORDER BY k.kaartnummer DESC LIMIT 2000').all();
    const bevat = (waarde, filter) => !filter || String(waarde).toLowerCase().includes(filter.toLowerCase());
    const kaarten = [];
    for (const k of alle) {
      const n = naamDelen(k.naam);
      const regels = urenregels(k, h);
      const netto = regels.reduce((t, r) => t + (r.t.nettoMinuten || 0), 0);
      const rij = { ...k, ...n, maand: maandVan(k.van), netto, zonderRit: regels.filter((r) => !r.o.rit_id).length };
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
  <td class="num">${urenDec(k.netto)}${k.zonderRit ? ` <span class="badge b-warn" title="${k.zonderRit} regel(s) zonder ritnummer">!</span>` : ''}</td>
  <td>${e(k.init)}</td><td>${e(k.voornaam)}</td><td>${e(k.achternaam)}</td>
</tr>`
      )
      .join('');
    const inhoud = `<div class="pagehead"><div><h1>Urenbeheer</h1><p>Elke maandag om 00:00 krijgt iedere medewerker een uurkaart voor die week. De regels komen vanzelf uit de ritregistratie.</p></div></div>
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
  const m = pathname.match(/^\/planner\/uren\/kaart\/([^/]+)(\/regel\/([^/]+))?$/);
  if (!m) return false;
  const kaart = db.prepare('SELECT k.*, g.naam FROM uurkaarten k LEFT JOIN gebruikers g ON g.id = k.gebruiker_id WHERE k.id = ?').get(m[1]);
  if (!kaart) return h.stuurHtml(res, 404, 'Uurkaart niet gevonden.'), true;
  const kaartPad = `/planner/uren/kaart/${kaart.id}`;

  // Ritnummer van een urenregel wijzigen.
  if (m[3] && methode === 'POST') {
    if (!h.kan(gebruiker, 'chauffeurs', h.BEWERKEN)) return h.redirect(res, `${kaartPad}?fout=recht`), true;
    const v = await h.leesFormulier(req);
    const o = db.prepare('SELECT o.*, w.chauffeur_id, w.datum FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE o.id = ?').get(m[3]);
    if (!o || o.chauffeur_id !== kaart.gebruiker_id || o.datum < kaart.van || o.datum > kaart.tot) return h.redirect(res, `${kaartPad}?fout=regel`), true;
    if (o.factuur_id || h.dagOpFactuur(o.werkdag_id)) return h.redirect(res, `${kaartPad}?fout=factuur`), true;
    const nieuwRit = String(v.rit_id || '') || null;
    let rit = null;
    if (nieuwRit) {
      rit = db.prepare("SELECT * FROM ritten WHERE id = ? AND status != 'geannuleerd'").get(nieuwRit);
      if (!rit) return h.redirect(res, `${kaartPad}?fout=rit`), true;
      if (rit.factuur_id) return h.redirect(res, `${kaartPad}?fout=ritfactuur`), true;
    }
    const oudRit = o.rit_id;
    if (oudRit) {
      const oud = db.prepare('SELECT factuur_id FROM ritten WHERE id = ?').get(oudRit);
      if (oud && oud.factuur_id) return h.redirect(res, `${kaartPad}?fout=ritfactuur`), true;
    }
    db.prepare('UPDATE opdrachten SET rit_id = ?, klant_id = COALESCE(?, klant_id) WHERE id = ?').run(nieuwRit, rit ? rit.klant_id : null, o.id);
    if (oudRit) h.herberekenRit(oudRit);
    if (nieuwRit) h.herberekenRit(nieuwRit);
    logActie(gebruiker, 'Ritnummer urenregel gewijzigd', 'uurkaart', kaart.id, `${kaart.kaartnummer}, ${o.datum}: ${oudRit || '—'} → ${rit ? rit.ritnummer : '—'}`);
    return h.redirect(res, `${kaartPad}?ok=1`), true;
  }
  if (methode !== 'GET' || m[3]) return false;

  const regels = urenregels(kaart, h);
  const ritten = db
    .prepare(
      `SELECT r.id, r.ritnummer, r.datum, r.factuur_id, k.naam AS klant FROM ritten r LEFT JOIN klanten k ON k.id = r.klant_id
       WHERE r.status != 'geannuleerd' AND (r.factuur_id IS NULL OR r.id IN (SELECT rit_id FROM opdrachten o JOIN werkdagen w ON w.id = o.werkdag_id WHERE w.chauffeur_id = ? AND w.datum BETWEEN ? AND ?))
       ORDER BY r.ritnummer DESC LIMIT 400`
    )
    .all(kaart.gebruiker_id, kaart.van, kaart.tot);
  const magWijzigen = h.kan(gebruiker, 'chauffeurs', h.BEWERKEN);
  const ritKeuze = (o) => {
    const opties = ritten.map((r) => `<option value="${e(r.id)}"${r.id === o.rit_id ? ' selected' : ''}>${e(String(r.ritnummer))}${r.klant ? ` – ${e(r.klant)}` : ''}</option>`).join('');
    return `<select name="rit_id" data-auto-submit-leeg aria-label="Ritnummer"><option value="">—</option>${opties}</select>`;
  };
  let totaal = 0;
  let totaalKm = 0;
  const ritInfo = (id) => (id ? db.prepare('SELECT * FROM ritten WHERE id = ?').get(id) : null);
  const rijen = regels
    .map(({ werkdag, o, t }) => {
      totaal += t.nettoMinuten || 0;
      totaalKm += t.kmTotaal || 0;
      const opFactuur = o.factuur_id || h.dagOpFactuur(werkdag.id);
      const rit = ritInfo(o.rit_id);
      const eind = o.status === 'bezig' ? 'nu' : o.eind_tijd === '00:00' && o.start_tijd !== '00:00' ? '24:00' : o.eind_tijd || '—';
      const uursoort = rit ? (rit.prijs_type === 'regie' ? 'Regie' : rit.prijs_type === 'groupage' ? 'Groupage' : 'Vaste prijs') : o.tarief_naam || '—';
      const tariefFactuur = rit && rit.prijs_type === 'regie' && rit.uurtarief ? h.euro(rit.uurtarief) : '—';
      const omschrijving = rit ? rit.naam || [rit.ophaal_adres, rit.aflever_adres].filter(Boolean).join(' → ') : [o.start_plaats, o.eind_plaats].filter(Boolean).join(' → ');
      return `<tr>
  <td class="col-rit">${
    magWijzigen && !opFactuur
      ? `<form method="post" action="${kaartPad}/regel/${e(o.id)}" class="rit-regel" data-geen-annuleer>${ritKeuze(o)}</form>`
      : rit
        ? `<a href="/rit/${e(rit.id)}">${e(String(rit.ritnummer))}</a>${opFactuur ? ' <span class="badge">gefactureerd</span>' : ''}`
        : '—'
  }</td>
  <td class="nowrap"><a href="/planner/chauffeurs/${e(kaart.gebruiker_id)}/uren/${e(werkdag.id)}">${dagKort(werkdag.datum)} ${fmtDatum(werkdag.datum)}</a></td>
  <td>${e(o.klant_naam || '—')}</td>
  <td>${e(omschrijving || '—')}</td>
  <td>${e(uursoort)}</td>
  <td class="nowrap">${e(o.start_tijd || '—')}–${e(eind)}</td>
  <td class="num"><b>${urenDec(t.nettoMinuten || 0)}</b></td>
  <td class="num nowrap">${tariefFactuur}</td>
  <td class="num nowrap">${h.kostprijsPerUur ? h.euro(h.kostprijsPerUur) : '—'}</td>
  <td>${e(werkdag.opmerkingen || '')}</td>
  <td class="num">${t.kmTotaal != null ? t.kmTotaal.toLocaleString('nl-NL') : '—'}</td>
  <td>${rit ? `<a class="btn sm ghost" href="/rit/${e(rit.id)}">Ga naar rit</a>` : ''}</td>
</tr>`;
    })
    .join('');
  const melding = url.searchParams.get('ok')
    ? '<div class="flash ok">Ritnummer opgeslagen.</div>'
    : url.searchParams.get('fout')
      ? `<div class="flash error">${e(
          {
            recht: 'Je mag de uren niet wijzigen.',
            regel: 'Deze urenregel hoort niet bij deze kaart.',
            factuur: 'Deze urenregel staat op een factuur en kan niet meer veranderen.',
            rit: 'Die rit bestaat niet (meer).',
            ritfactuur: 'Die rit staat al op een factuur; daar kan geen urenregel meer bij of af.',
          }[url.searchParams.get('fout')] || 'Er ging iets mis.'
        )}</div>`
      : '';
  const vorige = db.prepare('SELECT id FROM uurkaarten WHERE gebruiker_id = ? AND van < ? ORDER BY van DESC LIMIT 1').get(kaart.gebruiker_id, kaart.van);
  const volgende = db.prepare('SELECT id FROM uurkaarten WHERE gebruiker_id = ? AND van > ? ORDER BY van LIMIT 1').get(kaart.gebruiker_id, kaart.van);
  const n = naamDelen(kaart.naam);
  const persoon = db.prepare('SELECT email FROM gebruikers WHERE id = ?').get(kaart.gebruiker_id) || {};
  const kv = (k, v) => `<div class="kv-rij"><span>${k}</span><b>${v}</b></div>`;
  const inhoud = `<div class="pagehead"><div><h1>Uurkaart ${e(kaart.kaartnummer)}</h1><p>Urenbeheer</p></div>
  <div class="actions">${vorige ? `<a class="btn sm" href="/planner/uren/kaart/${e(vorige.id)}">← Vorige week</a>` : ''}${volgende ? `<a class="btn sm" href="/planner/uren/kaart/${e(volgende.id)}">Volgende week →</a>` : ''}<a class="btn sm" href="/planner/uren">Alle uurkaarten</a></div></div>
${melding}
<div class="uurkaart-panelen">
  <section class="card"><div class="card-head"><h2>Urenkaart</h2></div>
    ${kv('Kaartnummer', e(kaart.kaartnummer))}${kv('Jaar', kaart.jaar)}${kv('Maand', maandVan(kaart.van))}${kv('Week', kaart.week)}${kv('Periode', `${fmtDatum(kaart.van)} t/m ${fmtDatum(kaart.tot)}`)}
    <div class="kv-rij kv-totaal"><span>Uren totaal</span><b>${urenDec(totaal)}</b></div>
    ${kv('Km totaal', totaalKm ? totaalKm.toLocaleString('nl-NL') : '—')}
  </section>
  <section class="card"><div class="card-head"><h2>Persoon</h2><a class="btn sm" href="/planner/chauffeurs/${e(kaart.gebruiker_id)}/uren">Ritregistratie</a></div>
    ${kv('Naam', e(n.voornaam))}${kv('Achternaam', e(n.achternaam || '—'))}${kv('Initialen', e(n.init))}${kv('E-mail', e(persoon.email || '—'))}
  </section>
</div>
<section class="card flush"><div class="card-head uren-kopbalk"><h2>Urenregels</h2><span class="small" style="color:#C9D4FF">Ritnummer per regel aanpassen in de eerste kolom</span></div>
<div class="tablewrap"><table class="table urenregels">
<thead><tr><th>Ritnr</th><th>Datum</th><th>Klant</th><th>Omschrijving</th><th>Uursoort</th><th>Tijd</th><th class="num">Uren</th><th class="num">Tarief factuur</th><th class="num">Tarief kostprijs</th><th>Opmerking</th><th class="num">Km</th><th></th></tr></thead>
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
