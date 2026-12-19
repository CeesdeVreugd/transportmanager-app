// Relaties synchroniseren tussen de app en Reeleezee (V84), in beide richtingen.
//
// Per gekoppelde relatie wordt per veld vergeleken met de stand van de vorige
// sync (klanten.rlz_sync). Alleen in de app gewijzigd → naar Reeleezee; alleen
// in Reeleezee gewijzigd → naar de app; aan beide kanten anders gewijzigd →
// conflict (de gebruiker kiest). Nieuwe relaties komen aan de andere kant erbij
// (transporteurs niet naar Reeleezee). Verwijderen gaat nooit mee.
import db, { nieuweId, appInstelling, zetAppInstelling } from './db.js';
import { escapeHtml as e, icoon } from './render.js';
import { kan, BEWERKEN } from './rechten.js';
import { logActie } from './inloggen.js';
import { straatEnNummer, adresAangevuld } from './factuurdocument.js';
import * as rlz from './reeleezee.js';

export const VELDEN = [
  ['naam', 'Naam'],
  ['adres', 'Adres'],
  ['postcode', 'Postcode'],
  ['plaats', 'Plaats'],
  ['kvk', 'KvK-nummer'],
  ['email', 'Factuur-e-mail (alleen van Reeleezee naar de app)'],
];
const LABEL = Object.fromEntries(VELDEN);

const eersteMail = (x) => String(x || '').split(/[;,\s]+/).find((m) => m.includes('@')) || '';
// Adres in één regel ("Straat 1, 1234 AB Plaats") eerst splitsen.
const gesplitst = (k) => adresAangevuld({ adres: String(k.adres || '').split(/\r?\n/)[0].trim(), postcode: String(k.postcode || '').trim(), plaats: String(k.plaats || '').trim() });
function appWaarden(k) {
  const a = gesplitst(k);
  return {
    naam: String(k.naam || '').trim(),
    adres: String(a.adres || '').trim(),
    postcode: String(a.postcode || '').trim(),
    plaats: String(a.plaats || '').trim(),
    kvk: String(k.kvk_nummer || '').trim(),
    email: eersteMail(k.factuur_email) || eersteMail(k.email),
  };
}
function rlzWaarden(c) {
  return { naam: c.naam || '', adres: c.adres || '', postcode: c.postcode || '', plaats: c.plaats || '', kvk: c.kvk || '', email: c.email || '' };
}
// Vergelijkbaar maken: hoofdletters, spaties en leestekens tellen niet mee.
function norm(veld, w) {
  const t = String(w || '').trim().toLowerCase();
  if (veld === 'postcode' || veld === 'kvk' || veld === 'adres') return t.replace(/[\s.,-]+/g, '');
  if (veld === 'naam') return t.replace(/\s+/g, ' ').replace(/\.$/, '');
  return t.replace(/\s+/g, ' ');
}
function leesSnap(k) {
  try {
    return JSON.parse(k.rlz_sync || 'null');
  } catch {
    return null;
  }
}

/** Bepaalt wat er moet gebeuren. Haalt de klanten vers uit Reeleezee. */
export async function maakPlan() {
  const op = await rlz.rlzKlantenOphalen();
  if (!op.ok) return { ok: false, fout: op.tekst };
  const rk = op.klanten;
  const perId = new Map(rk.map((c) => [c.id, c]));
  const app = db.prepare('SELECT * FROM klanten ORDER BY naam').all();
  const gebruikt = new Set(app.filter((k) => k.rlz_id && perId.has(k.rlz_id)).map((k) => k.rlz_id));
  const plan = { koppelen: [], naarApp: [], naarRlz: [], conflicten: [], nieuwInRlz: [], nieuwInApp: [], verdwenen: [], nietSchrijfbaar: [], alleenApp: [] };

  const vergelijk = (k, c, snap) => {
    const a = appWaarden(k);
    const r = rlzWaarden(c);
    for (const [veld] of VELDEN) {
      const na = norm(veld, a[veld]);
      const nr = norm(veld, r[veld]);
      if (na === nr) continue;
      const s = snap && veld in snap ? snap[veld] : undefined;
      const item = { klantId: k.id, rlzId: c.id, naam: k.naam, veld, app: a[veld], rlz: r[veld] };
      // E-mail staat in Reeleezee bij een contactpersoon en is via de API niet te schrijven:
      // alleen van Reeleezee naar de app.
      if (veld === 'email') {
        if (!nr) continue;
        if (!na || (s !== undefined && na === s)) plan.naarApp.push(item);
        else plan.alleenApp.push(item);
        continue;
      }
      // Een leeg veld wist nooit iets aan de andere kant: de lege kant wordt gevuld.
      if (!na) plan.naarApp.push(item);
      else if (!nr && appInstelling(`rlz_veld_niet_schrijfbaar_${veld}`) === '1') plan.nietSchrijfbaar.push(item);
      else if (!nr) plan.naarRlz.push(item);
      else if (s !== undefined && na === s) plan.naarApp.push(item);
      else if (s !== undefined && nr === s) plan.naarRlz.push(item);
      else plan.conflicten.push(item);
    }
  };

  for (const k of app) {
    if (k.rlz_id && perId.has(k.rlz_id)) {
      vergelijk(k, perId.get(k.rlz_id), leesSnap(k));
      continue;
    }
    if (k.rlz_id) plan.verdwenen.push({ klantId: k.id, naam: k.naam });
    const vrij = rk.filter((c) => !gebruikt.has(c.id));
    const v = rlz.rlzKlantVoorstel(k, vrij);
    if (v) {
      gebruikt.add(v.id);
      plan.koppelen.push({ klantId: k.id, rlzId: v.id, naam: k.naam, rlzNaam: perId.get(v.id).naam, op: v.op });
      vergelijk(k, perId.get(v.id), null);
    } else if (k.type !== 'transporteur') {
      plan.nieuwInRlz.push({ klantId: k.id, naam: k.naam });
    }
  }
  for (const c of rk) if (!gebruikt.has(c.id)) plan.nieuwInApp.push({ rlzId: c.id, naam: c.naam, plaats: c.plaats });
  plan.ok = true;
  plan.aantal = plan.koppelen.length + plan.naarApp.length + plan.naarRlz.length + plan.nieuwInRlz.length + plan.nieuwInApp.length;
  return plan;
}

const KOLOM = { naam: 'naam', adres: 'adres', postcode: 'postcode', plaats: 'plaats', kvk: 'kvk_nummer', email: 'factuur_email' };
function zetAppVeld(klantId, veld, waarde) {
  const k = db.prepare('SELECT * FROM klanten WHERE id = ?').get(klantId);
  if (!k) return;
  const w = String(waarde || '').trim() || null;
  if (veld === 'naam' && !w) return;
  if (['adres', 'postcode', 'plaats'].includes(veld)) {
    // Eerst het adres netjes over de drie velden verdelen.
    const a = gesplitst(k);
    db.prepare('UPDATE klanten SET adres = ?, postcode = ?, plaats = ? WHERE id = ?').run(a.adres || null, a.postcode || null, a.plaats || null, klantId);
  }
  db.prepare(`UPDATE klanten SET ${KOLOM[veld]} = ? WHERE id = ?`).run(w, klantId);
  if (veld === 'email' && w && !k.email) db.prepare('UPDATE klanten SET email = ? WHERE id = ?').run(w, klantId);
}
function rlzVeldenVoor(waarden, velden) {
  const uit = {};
  for (const veld of velden) {
    const w = String(waarden[veld] || '').trim();
    if (veld === 'naam' && w) uit.Name = w.slice(0, 200);
    if (veld === 'adres') {
      const { straat, nummer } = straatEnNummer(w);
      uit.Street = straat.slice(0, 100);
      uit.StreetNumber = nummer.slice(0, 20);
    }
    if (veld === 'postcode') uit.PostalCode = w.slice(0, 20);
    if (veld === 'plaats') uit.City = w.slice(0, 100);
    if (veld === 'kvk') uit.ChamberOfCommerceNumber = w.replace(/\s/g, '').slice(0, 20);
    if (veld === 'email') uit.EMail = w.slice(0, 200);
  }
  return uit;
}

let bezig = false;
/**
 * Voert een plan uit. keuzes: { "<klantId>|<veld>": "app" | "rlz" } voor conflicten.
 * Zonder keuze blijft een conflict staan (en wordt het later opnieuw gemeld).
 */
export async function voerUit(plan, { keuzes = {}, gebruiker = null, auto = false } = {}) {
  if (bezig) return { ok: false, fout: 'Er loopt al een synchronisatie.' };
  bezig = true;
  const fouten = [];
  const telling = { gekoppeld: 0, naarApp: 0, naarRlz: 0, nieuwInRlz: 0, nieuwInApp: 0, conflicten: 0 };
  try {
    for (const x of plan.koppelen) {
      db.prepare('UPDATE klanten SET rlz_id = ?, rlz_sync = NULL WHERE id = ?').run(x.rlzId, x.klantId);
      telling.gekoppeld++;
    }
    const naarApp = [...plan.naarApp];
    const naarRlz = [...plan.naarRlz];
    const open = [];
    for (const c of plan.conflicten) {
      const k = keuzes[`${c.klantId}|${c.veld}`];
      if (k === 'app') naarRlz.push(c);
      else if (k === 'rlz') naarApp.push(c);
      else open.push(c);
    }
    telling.conflicten = open.length;
    for (const x of naarApp) {
      zetAppVeld(x.klantId, x.veld, x.rlz);
      telling.naarApp++;
    }
    // Naar Reeleezee: per relatie één aanroep met alle gewijzigde velden.
    const perRelatie = new Map();
    for (const x of naarRlz) {
      if (!perRelatie.has(x.rlzId)) perRelatie.set(x.rlzId, { klantId: x.klantId, naam: x.naam, velden: new Set() });
      perRelatie.get(x.rlzId).velden.add(x.veld);
    }
    const mislukt = new Set();
    for (const [rlzId, p] of perRelatie) {
      if (fouten.length >= 2) break; // Reeleezee blokkeert anders de login
      const k = db.prepare('SELECT * FROM klanten WHERE id = ?').get(p.klantId);
      const velden = rlzVeldenVoor(appWaarden(k), [...p.velden]);
      if (!velden.Name) velden.Name = String(k.naam).slice(0, 200);
      const r = await rlz.rlzKlantBijwerken(rlzId, velden);
      if (!r.ok) {
        fouten.push(`${p.naam}: ${r.tekst}`);
        mislukt.add(p.klantId);
      } else telling.naarRlz += p.velden.size;
    }
    for (const x of plan.nieuwInRlz) {
      if (fouten.length >= 2) break;
      const k = db.prepare('SELECT * FROM klanten WHERE id = ? AND rlz_id IS NULL').get(x.klantId);
      if (!k) continue;
      const r = await rlz.rlzKlantAanmaken(k, straatEnNummer(k.adres));
      if (r.fout) {
        fouten.push(`${k.naam}: ${r.fout}`);
        continue;
      }
      db.prepare('UPDATE klanten SET rlz_id = ? WHERE id = ?').run(r.id, k.id);
      telling.nieuwInRlz++;
    }
    const cache = rlz.rlzCache().klanten || [];
    const perId = new Map(cache.map((c) => [c.id, c]));
    for (const x of plan.nieuwInApp) {
      if (db.prepare('SELECT 1 FROM klanten WHERE rlz_id = ?').get(x.rlzId)) continue;
      const c = perId.get(x.rlzId);
      if (!c || !c.naam) continue;
      db.prepare(
        `INSERT INTO klanten (id, naam, type, adres, postcode, plaats, kvk_nummer, email, factuur_email, rlz_id)
         VALUES (?, ?, 'klant', ?, ?, ?, ?, ?, ?, ?)`
      ).run(nieuweId(), c.naam, c.adres || null, c.postcode || null, c.plaats || null, c.kvk || null, c.email || null, c.email || null, c.id);
      telling.nieuwInApp++;
    }
    const nietOvergenomen = new Set();
    if (perRelatie.size) {
      // Controle: heeft Reeleezee de wijzigingen echt overgenomen?
      const na = await rlz.rlzKlantenOphalen().catch(() => ({ ok: false }));
      if (na.ok) {
        const perId2 = new Map(na.klanten.map((c) => [c.id, c]));
        for (const [rlzId, p] of perRelatie) {
          if (mislukt.has(p.klantId) || !perId2.has(rlzId)) continue;
          const k = db.prepare('SELECT * FROM klanten WHERE id = ?').get(p.klantId);
          const a = appWaarden(k);
          const r = rlzWaarden(perId2.get(rlzId));
          const anders = [...p.velden].filter((veld) => norm(veld, a[veld]) !== norm(veld, r[veld]));
          if (anders.length) {
            fouten.push(`${p.naam}: Reeleezee meldde "gelukt" maar heeft ${anders.map((v) => LABEL[v]).join(', ')} niet overgenomen.`);
            telling.naarRlz -= anders.length;
            for (const v of anders) nietOvergenomen.add(`${p.klantId}|${v}`);
            for (const v of anders) zetAppInstelling(`rlz_veld_niet_schrijfbaar_${v}`, '1');
          }
        }
      }
    }
    // Nieuwe stand vastleggen per gekoppelde relatie (open conflicten en mislukte velden niet).
    const nogOpen = new Set(open.map((c) => `${c.klantId}|${c.veld}`));
    const nuCache = new Map((rlz.rlzCache().klanten || []).map((c) => [c.id, c]));
    for (const k of db.prepare('SELECT * FROM klanten WHERE rlz_id IS NOT NULL').all()) {
      if (!nuCache.has(k.rlz_id)) continue;
      const oud = leesSnap(k) || {};
      const a = appWaarden(k);
      const snap = { ...oud };
      for (const [veld] of VELDEN) {
        if (nogOpen.has(`${k.id}|${veld}`) || nietOvergenomen.has(`${k.id}|${veld}`)) continue;
        if (mislukt.has(k.id) && perRelatie.has(k.rlz_id) && perRelatie.get(k.rlz_id).velden.has(veld)) continue;
        snap[veld] = norm(veld, a[veld]);
      }
      db.prepare('UPDATE klanten SET rlz_sync = ? WHERE id = ?').run(JSON.stringify(snap), k.id);
    }
    // Cache bijwerken met wat we naar Reeleezee stuurden, zodat het volgende plan klopt.
    const uitslag = { op: new Date().toISOString(), auto, telling, fouten, conflicten: open };
    zetAppInstelling('rlz_sync_laatste', JSON.stringify(uitslag));
    if (gebruiker) logActie(gebruiker, 'Relaties gesynchroniseerd met Reeleezee', 'klant', null, JSON.stringify(telling));
    return { ok: !fouten.length, ...uitslag };
  } finally {
    bezig = false;
  }
}

/** Automatische sync (zonder keuzes): conflicten blijven staan tot iemand kiest. */
export async function autoSync() {
  if (appInstelling('rlz_sync_auto') !== '1' || !rlz.rlzIngesteld() || bezig) return;
  try {
    const plan = await maakPlan();
    if (!plan.ok) {
      zetAppInstelling('rlz_sync_laatste', JSON.stringify({ op: new Date().toISOString(), auto: true, telling: {}, fouten: [plan.fout], conflicten: [] }));
      return;
    }
    await voerUit(plan, { auto: true });
  } catch (fout) {
    console.error('[Reeleezee-sync]', fout);
  }
}
let uitgesteld = null;
/** Na het opslaan van een klant: over 15 seconden synchroniseren. */
export function syncBinnenkort() {
  if (appInstelling('rlz_sync_auto') !== '1') return;
  clearTimeout(uitgesteld);
  uitgesteld = setTimeout(() => autoSync(), 15000);
  uitgesteld.unref?.();
}
export function startSyncTimer() {
  setInterval(() => autoSync(), 30 * 60e3).unref();
}

// ---------------------------------------------------------------- pagina
function laatste() {
  try {
    return JSON.parse(appInstelling('rlz_sync_laatste') || 'null');
  } catch {
    return null;
  }
}
const datumTijd = (iso) => new Date(iso).toLocaleString('nl-NL', { timeZone: 'Europe/Amsterdam', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function planHtml(plan, magBewerken) {
  const lijst = (titel, items, tekst) =>
    items.length ? `<h3>${titel} (${items.length})</h3><ul class="synclijst">${items.slice(0, 200).map((x) => `<li>${tekst(x)}</li>`).join('')}${items.length > 200 ? `<li class="muted">… en ${items.length - 200} meer</li>` : ''}</ul>` : '';
  const wijz = (x, richting) => `<b>${e(x.naam)}</b> – ${e(LABEL[x.veld])}: <span class="muted">${e((richting === 'app' ? x.app : x.rlz) || '(leeg)')}</span> → ${e((richting === 'app' ? x.rlz : x.app) || '(leeg)')}`;
  const conflicten = plan.conflicten.length
    ? `<h3>Verschillen: kies welke klopt (${plan.conflicten.length})</h3>
<div class="tabel-wrap"><table class="tabel"><thead><tr><th>Relatie</th><th>Veld</th><th>In de app</th><th>In Reeleezee</th></tr></thead><tbody>${plan.conflicten
        .map((c) => {
          const n = `keuze_${c.klantId}|${c.veld}`;
          return `<tr><td>${e(c.naam)}</td><td>${e(LABEL[c.veld])}</td>
<td><label class="check"><input type="radio" name="${e(n)}" value="app"> ${e(c.app || '(leeg)')}</label></td>
<td><label class="check"><input type="radio" name="${e(n)}" value="rlz"> ${e(c.rlz || '(leeg)')}</label></td></tr>`;
        })
        .join('')}</tbody></table></div><p class="hint">Niets gekozen = blijft zoals het is en wordt bij de volgende sync weer gevraagd.</p>`
    : '';
  const leeg = !plan.aantal && !plan.conflicten.length;
  return `<form method="post" action="/planner/klanten/reeleezee" class="form"><input type="hidden" name="stap" value="uitvoeren">
${leeg ? '<div class="flash ok">De app en Reeleezee zijn gelijk. Er hoeft niets te gebeuren.</div>' : ''}
${lijst('Koppelen (zelfde relatie gevonden)', plan.koppelen, (x) => `<b>${e(x.naam)}</b> ↔ ${e(x.rlzNaam)} <span class="muted">(op ${e(x.op)})</span>`)}
${lijst('Van Reeleezee naar de app', plan.naarApp, (x) => wijz(x, 'app'))}
${lijst('Van de app naar Reeleezee', plan.naarRlz, (x) => wijz(x, 'rlz'))}
${lijst('Nieuw in Reeleezee aanmaken', plan.nieuwInRlz, (x) => `<b>${e(x.naam)}</b>`)}
${lijst('Nieuw in de app aanmaken', plan.nieuwInApp, (x) => `<b>${e(x.naam)}</b>${x.plaats ? ` <span class="muted">${e(x.plaats)}</span>` : ''}`)}
${lijst('E-mail verschilt (de app houdt zijn eigen adres; e-mail gaat niet naar Reeleezee)', plan.alleenApp, (x) => `<b>${e(x.naam)}</b>: app ${e(x.app)} · Reeleezee ${e(x.rlz)}`)}
${lijst('Nog niet mogelijk: Reeleezee neemt dit veld via de koppeling (nog) niet over', plan.nietSchrijfbaar, (x) => `<b>${e(x.naam)}</b> – ${e(LABEL[x.veld])}: ${e(x.app)}`)}
${lijst('Gekoppeld, maar niet meer in Reeleezee (gearchiveerd of verwijderd) – blijft ongemoeid', plan.verdwenen, (x) => e(x.naam))}
${conflicten}
${magBewerken && !leeg ? `<div class="actions"><button class="btn primary">${icoon('check')}Synchronisatie uitvoeren</button><a class="btn ghost" href="/planner/klanten">Annuleren</a></div>` : ''}
</form>`;
}

export async function behandelRlzSync(req, res, url, gebruiker, h) {
  if (url.pathname !== '/planner/klanten/reeleezee') return false;
  const toon = (inhoud) => h.stuurHtml(res, 200, h.layout({ titel: 'Sync met Reeleezee', actief: 'klanten', gebruiker, inhoud }));
  const magBewerken = kan(gebruiker, 'relaties', BEWERKEN);
  const kop = `<div class="pagehead"><div><h1>Sync met Reeleezee</h1><p>Relaties in de app en in Reeleezee gelijk houden, in beide richtingen. Verwijderen gaat nooit mee.</p></div><div class="actions"><a class="btn ghost" href="/planner/klanten">Terug naar klanten</a></div></div>`;
  if (!rlz.rlzIngesteld())
    return toon(`${kop}<div class="flash info">De Reeleezee-koppeling is nog niet ingesteld. Dat doet een beheerder bij Facturatie → Reeleezee.</div>`), true;

  if (req.method === 'POST') {
    if (!magBewerken) return h.stuurHtml(res, 403, 'Geen toegang.'), true;
    const v = await h.leesFormulier(req);
    if (v.stap === 'auto') {
      zetAppInstelling('rlz_sync_auto', v.aan === '1' ? '1' : '0');
      logActie(gebruiker, `Automatische Reeleezee-sync ${v.aan === '1' ? 'aan' : 'uit'}`, 'klant');
      return h.redirect(res, '/planner/klanten/reeleezee'), true;
    }
    const plan = await maakPlan();
    if (!plan.ok) return toon(`${kop}<div class="flash fout">${e(plan.fout)}</div>`), true;
    const keuzes = {};
    for (const [k, w] of v._raw || []) if (k.startsWith('keuze_') && (w === 'app' || w === 'rlz')) keuzes[k.slice(6)] = w;
    const r = await voerUit(plan, { keuzes, gebruiker });
    if (r.ok && appInstelling('rlz_sync_auto') === null) zetAppInstelling('rlz_sync_auto', '1');
    return h.redirect(res, '/planner/klanten/reeleezee?klaar=1'), true;
  }

  const plan = await maakPlan();
  const rk = rlz.rlzCache().klanten || [];
  const rkIds = new Set(rk.map((c) => c.id));
  const app = db.prepare('SELECT type, rlz_id FROM klanten').all();
  const appKlanten = app.filter((k) => k.type !== 'transporteur');
  const gekoppeld = app.filter((k) => k.rlz_id && rkIds.has(k.rlz_id)).length;
  const totalen = `<section class="card"><h2>Totalen</h2>
<div class="tabel-wrap"><table class="tabel"><tbody>
<tr><td>Relaties in de app</td><td class="num"><b>${app.length}</b></td><td class="muted small">${appKlanten.length} klanten · ${app.length - appKlanten.length} transporteurs</td></tr>
<tr><td>Relaties in Reeleezee (klanten, niet gearchiveerd)</td><td class="num"><b>${rk.length}</b></td><td></td></tr>
<tr><td>Gekoppeld</td><td class="num"><b>${gekoppeld}</b></td><td class="muted small">${appKlanten.length - app.filter((k) => k.type !== 'transporteur' && k.rlz_id && rkIds.has(k.rlz_id)).length} klant(en) in de app nog zonder Reeleezee-relatie · ${rk.length - gekoppeld} Reeleezee-relatie(s) nog zonder klant in de app</td></tr>
</tbody></table></div>
<p class="hint">Na een volledige sync is "Relaties in Reeleezee" gelijk aan "Gekoppeld", en hebben alle klanten in de app een Reeleezee-relatie. Transporteurs gaan niet naar Reeleezee.</p></section>`;
  const l = laatste();
  const t = l && l.telling ? l.telling : {};
  const uitslag = l
    ? `<section class="card"><h2>Laatste sync</h2><p>${datumTijd(l.op)}${l.auto ? ' (automatisch)' : ''}: ${t.gekoppeld || 0} gekoppeld · ${t.naarApp || 0} velden naar de app · ${t.naarRlz || 0} velden naar Reeleezee · ${t.nieuwInRlz || 0} nieuw in Reeleezee · ${t.nieuwInApp || 0} nieuw in de app${t.conflicten ? ` · <b>${t.conflicten} verschil(len) om te kiezen</b>` : ''}</p>
${(l.fouten || []).length ? `<div class="flash fout">${l.fouten.map(e).join('<br>')}</div>` : ''}</section>`
    : '';
  const auto = appInstelling('rlz_sync_auto') === '1';
  const autoKaart = magBewerken
    ? `<section class="card form"><h2>Automatisch</h2><p class="hint">${auto ? 'Aan: elk half uur, en direct na het opslaan van een klant in de app. Verschillen aan beide kanten worden niet automatisch beslist; die zie je hier.' : 'Uit. Na de eerste geslaagde sync gaat dit vanzelf aan.'}</p>
<form method="post" action="/planner/klanten/reeleezee" class="form"><input type="hidden" name="stap" value="auto"><input type="hidden" name="aan" value="${auto ? '0' : '1'}"><button class="btn ${auto ? 'ghost' : ''}">${auto ? 'Automatisch uitzetten' : 'Automatisch aanzetten'}</button></form></section>`
    : '';
  return (
    toon(`${kop}${url.searchParams.get('klaar') ? '<div class="flash ok">Synchronisatie uitgevoerd.</div>' : ''}
${totalen}
${uitslag}
<section class="card"><h2>Wat de sync nu zou doen</h2>${plan.ok ? planHtml(plan, magBewerken) : `<div class="flash fout">${e(plan.fout)}</div>`}</section>
${autoKaart}`),
    true
  );
}
