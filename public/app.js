// Zoals WorkPortal: klikbare tabelregels (tr[data-href]) en bevestigen via
// data-confirm op een formulier.
document.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-href]');
  if (tr && !e.target.closest('a,button,input,select,label,td.chk')) window.location = tr.getAttribute('data-href');
});
document.addEventListener('submit', (e) => {
  // Een knop met eigen data-confirm (bijv. "Dag verwijderen") is al bevestigd.
  if (e.submitter && e.submitter.hasAttribute('data-confirm')) return;
  const msg = e.target.getAttribute('data-confirm');
  if (msg && !window.confirm(msg)) e.preventDefault();
});
document.addEventListener('click', (e) => {
  const knop = e.target.closest('button[data-confirm], a[data-confirm]');
  if (knop && !window.confirm(knop.getAttribute('data-confirm'))) e.preventDefault();
});

// Menu-dropdowns (details/summary in de topbalk) altijd sluiten zodra je
// ergens op klikt binnen het menu (een link naar een pagina) of daarbuiten -
// zonder dit bleven ze op sommige pagina's/apparaten openstaan.
document.querySelectorAll('.navgroup').forEach((details) => {
  details.querySelectorAll('a.navlink').forEach((link) => {
    link.addEventListener('click', () => details.removeAttribute('open'));
  });
});
document.addEventListener('click', (event) => {
  document.querySelectorAll('.navgroup[open]').forEach((details) => {
    if (!details.contains(event.target)) details.removeAttribute('open');
  });
});

// Kleine progressive-enhancement helper: rit-status direct bijwerken zonder
// volledige paginaherlading, met een gewone formulier-fallback als fetch faalt.
document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!form.matches('form[data-status-form]')) return;
  event.preventDefault();
  const knop = form.querySelector('button[type="submit"]');
  const oorspronkelijkeTekst = knop ? knop.textContent : null;
  if (knop) { knop.disabled = true; knop.textContent = 'Bezig...'; }
  try {
    const data = new URLSearchParams(new FormData(form));
    const resp = await fetch(form.action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: data,
    });
    if (resp.redirected) {
      window.location.href = resp.url;
    } else {
      window.location.reload();
    }
  } catch (err) {
    if (knop) { knop.disabled = false; knop.textContent = oorspronkelijkeTekst; }
    alert('Bijwerken is niet gelukt. Controleer je verbinding en probeer opnieuw.');
  }
});

// Live kostprijs/klantprijs-indicatie en automatische routeberekening op het
// ritformulier. Alles blijft ook zonder JavaScript werken (gewone invulvelden).
function formatteerEuro(bedrag) {
  const n = Number(bedrag) || 0;
  return '€ ' + n.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function initRitPrijsCalculator() {
  const form = document.querySelector('[data-rit-formulier]');
  if (!form) return;

  const afstandInput = form.querySelector('[name="afstand_km"]');
  const voertuigSelect = form.querySelector('[name="voertuig_id"]');
  const klantprijsInput = form.querySelector('[name="klantprijs"]');
  const kostprijsUitkomst = form.querySelector('[data-kostprijs-uitkomst]');
  const suggestieUitkomst = form.querySelector('[data-suggestie-uitkomst]');
  const suggestieKnop = form.querySelector('[data-gebruik-suggestie]');
  const margePercentage = parseFloat(form.dataset.margePercentage || '0') || 0;

  const tolCheckboxes = () => Array.from(form.querySelectorAll('input[name="tol_ids"]'));

  function huidigeKostprijsPerKm() {
    const optie = voertuigSelect && voertuigSelect.selectedOptions ? voertuigSelect.selectedOptions[0] : null;
    return optie ? parseFloat(optie.dataset.kostprijsPerKm || '0') || 0 : 0;
  }

  function huidigeTolSom() {
    return tolCheckboxes()
      .filter((c) => c.checked)
      .reduce((som, c) => som + (parseFloat(c.dataset.bedrag || '0') || 0), 0);
  }

  function berekenEnToon() {
    const afstand = parseFloat(afstandInput ? afstandInput.value : '0') || 0;
    const kostprijs = afstand * huidigeKostprijsPerKm() + huidigeTolSom();
    const suggestie = kostprijs * (1 + margePercentage / 100);
    if (kostprijsUitkomst) kostprijsUitkomst.textContent = formatteerEuro(kostprijs);
    if (suggestieUitkomst) suggestieUitkomst.textContent = formatteerEuro(suggestie);
    if (suggestieKnop) suggestieKnop.dataset.suggestieWaarde = suggestie.toFixed(2);
  }

  if (afstandInput) afstandInput.addEventListener('input', berekenEnToon);
  if (voertuigSelect) voertuigSelect.addEventListener('change', berekenEnToon);
  tolCheckboxes().forEach((c) => c.addEventListener('change', berekenEnToon));

  if (suggestieKnop) {
    suggestieKnop.addEventListener('click', () => {
      if (klantprijsInput && suggestieKnop.dataset.suggestieWaarde) {
        klantprijsInput.value = suggestieKnop.dataset.suggestieWaarde;
      }
    });
  }

  const berekenRouteKnop = form.querySelector('[data-bereken-route]');
  const routeStatus = form.querySelector('[data-route-status]');
  if (berekenRouteKnop) {
    berekenRouteKnop.addEventListener('click', async () => {
      const stopAdressen = Array.from(form.querySelectorAll('[name="stop_adres"]')).map((el) => el.value.trim()).filter(Boolean);
      const ophaal = stopAdressen.length ? stopAdressen[0] : (form.querySelector('[name="ophaal_adres"]') || {}).value?.trim();
      const aflever = stopAdressen.length ? stopAdressen[stopAdressen.length - 1] : (form.querySelector('[name="aflever_adres"]') || {}).value?.trim();
      if (!ophaal || !aflever) {
        if (routeStatus) routeStatus.textContent = 'Vul eerst beide adressen in.';
        return;
      }
      const oorspronkelijkeTekst = berekenRouteKnop.textContent;
      berekenRouteKnop.disabled = true;
      berekenRouteKnop.textContent = 'Bezig...';
      if (routeStatus) routeStatus.textContent = '';
      try {
        const resp = await fetch('/planner/route-berekenen', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ophaal_adres: ophaal, aflever_adres: aflever }),
        });
        const data = await resp.json();
        if (!resp.ok || typeof data.afstand_km !== 'number') {
          if (routeStatus) routeStatus.textContent = data.fout || 'Route berekenen is niet gelukt. Vul de kilometers handmatig in.';
        } else {
          if (afstandInput) afstandInput.value = data.afstand_km;
          if (routeStatus) routeStatus.textContent = `Automatisch berekend: ${data.afstand_km} km.`;
          berekenEnToon();
        }
      } catch {
        if (routeStatus) routeStatus.textContent = 'Route berekenen is niet gelukt. Controleer je verbinding.';
      } finally {
        berekenRouteKnop.disabled = false;
        berekenRouteKnop.textContent = oorspronkelijkeTekst;
      }
    });
  }

  berekenEnToon();
}

document.addEventListener('DOMContentLoaded', initRitPrijsCalculator);

// Tariefafspraak-formulier: toon alleen de tariefvelden die bij het gekozen
// type horen (bijv. alleen 'per uur' bij type "per_uur").
function initTariefFormulier() {
  document.querySelectorAll('[data-tarief-formulier]').forEach(initEenTariefFormulier);
}
function initEenTariefFormulier(form) {
  const typeSelect = form.querySelector('[data-tarief-type]');
  const velden = Array.from(form.querySelectorAll('[data-tarief-veld]'));

  function bijwerken() {
    const gekozen = typeSelect.value;
    velden.forEach((label) => {
      const types = label.dataset.tariefVeld.split(',');
      const zichtbaar = types.includes(gekozen);
      label.hidden = !zichtbaar;
      if (!zichtbaar) {
        const input = label.querySelector('input');
        if (input) input.value = '';
      }
    });
  }

  typeSelect.addEventListener('change', bijwerken);
  bijwerken();
}

document.addEventListener('DOMContentLoaded', initTariefFormulier);

// Prijscalculator: automatische afstandsberekening (zelfde endpoint als het
// ritformulier) en het overnemen van de kostprijs/km van een gekozen voertuig.
function initPrijscalculatorFormulier() {
  const form = document.querySelector('[data-prijscalculator-formulier]');
  if (!form) return;

  const voertuigSelect = form.querySelector('[data-prijscalc-voertuig]');
  const kostprijsInput = form.querySelector('[data-prijscalc-kostprijs]');
  if (voertuigSelect && kostprijsInput) {
    voertuigSelect.addEventListener('change', () => {
      const optie = voertuigSelect.selectedOptions[0];
      if (optie && optie.dataset.kostprijsPerKm) {
        kostprijsInput.value = optie.dataset.kostprijsPerKm;
      }
    });
  }

  const berekenRouteKnop = form.querySelector('[data-bereken-route]');
  const routeStatus = form.querySelector('[data-route-status]');
  const afstandInput = form.querySelector('[name="afstand_km"]');
  if (berekenRouteKnop) {
    berekenRouteKnop.addEventListener('click', async () => {
      const ophaal = (form.querySelector('[name="ophaal_adres"]') || {}).value?.trim();
      const aflever = (form.querySelector('[name="aflever_adres"]') || {}).value?.trim();
      if (!ophaal || !aflever) {
        if (routeStatus) routeStatus.textContent = 'Vul eerst beide adressen in.';
        return;
      }
      const oorspronkelijkeTekst = berekenRouteKnop.textContent;
      berekenRouteKnop.disabled = true;
      berekenRouteKnop.textContent = 'Bezig...';
      if (routeStatus) routeStatus.textContent = '';
      try {
        const resp = await fetch('/planner/route-berekenen', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ophaal_adres: ophaal, aflever_adres: aflever }),
        });
        const data = await resp.json();
        if (!resp.ok || typeof data.afstand_km !== 'number') {
          if (routeStatus) routeStatus.textContent = data.fout || 'Route berekenen is niet gelukt. Vul de kilometers handmatig in.';
        } else {
          if (afstandInput) afstandInput.value = data.afstand_km;
          if (routeStatus) routeStatus.textContent = `Automatisch berekend: ${data.afstand_km} km (enkele reis).`;
        }
      } catch {
        if (routeStatus) routeStatus.textContent = 'Route berekenen is niet gelukt. Controleer je verbinding.';
      } finally {
        berekenRouteKnop.disabled = false;
        berekenRouteKnop.textContent = oorspronkelijkeTekst;
      }
    });
  }
}

document.addEventListener('DOMContentLoaded', initPrijscalculatorFormulier);

// Handtekening-canvas (chauffeur: taak afronden). Werkt met muis en touch;
// bij het versturen van het formulier wordt de tekening als PNG (data-URL)
// in een verborgen veld gezet, zodat het gewoon meegaat met de normale
// multipart-formulierverzending (geen fetch/blob nodig).
function initHandtekeningCanvas() {
  const canvas = document.querySelector('[data-handtekening-canvas]');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  ctx.strokeStyle = '#0A0A96';
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  let tekenen = false;
  let leeg = true;

  function positie(evt) {
    const rect = canvas.getBoundingClientRect();
    const punt = evt.touches && evt.touches.length ? evt.touches[0] : evt;
    return {
      x: ((punt.clientX - rect.left) / rect.width) * canvas.width,
      y: ((punt.clientY - rect.top) / rect.height) * canvas.height,
    };
  }

  function start(evt) {
    tekenen = true;
    leeg = false;
    const { x, y } = positie(evt);
    ctx.beginPath();
    ctx.moveTo(x, y);
    evt.preventDefault();
  }

  function teken(evt) {
    if (!tekenen) return;
    const { x, y } = positie(evt);
    ctx.lineTo(x, y);
    ctx.stroke();
    evt.preventDefault();
  }

  function stop() {
    tekenen = false;
  }

  canvas.addEventListener('mousedown', start);
  canvas.addEventListener('mousemove', teken);
  window.addEventListener('mouseup', stop);
  canvas.addEventListener('touchstart', start, { passive: false });
  canvas.addEventListener('touchmove', teken, { passive: false });
  canvas.addEventListener('touchend', stop);

  const wisKnop = document.querySelector('[data-handtekening-wissen]');
  if (wisKnop) {
    wisKnop.addEventListener('click', () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      leeg = true;
    });
  }

  const form = canvas.closest('form');
  if (form) {
    form.addEventListener('submit', () => {
      const hiddenInput = form.querySelector('[name="handtekening_data"]');
      if (hiddenInput && !leeg) {
        hiddenInput.value = canvas.toDataURL('image/png');
      }
    });
  }
}

document.addEventListener('DOMContentLoaded', initHandtekeningCanvas);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/service-worker.js')
      .then(() => initPushAbonnement())
      .catch(() => {
        // Stil falen: de app werkt ook prima zonder offline-ondersteuning/push.
      });
  });
}

// Pushmeldingen (chauffeur): abonneert dit toestel op pushmeldingen zodra er
// een VAPID-sleutel beschikbaar is (server heeft push ingesteld) en de
// gebruiker toestemming geeft. Faalt overal stil - de rest van de app werkt
// dan gewoon door zonder pushmeldingen (dezelfde aanpak als de routedienst).
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const ruw = window.atob(base64);
  return Uint8Array.from([...ruw].map((c) => c.charCodeAt(0)));
}

// iPhones/iPads laten pushmeldingen alleen toe als de app eerst is
// "toegevoegd aan het beginscherm" en van daaruit wordt geopend (Apple staat
// de Push API niet toe in een gewone Safari-tab). Zonder deze melding lijkt
// het dan of er niets gebeurt: er komt geen toestemmingsvraag en ook geen
// foutmelding. Deze functie toont daarom een duidelijke uitleg zolang dat
// nog niet is gebeurd.
function toonIosInstallatieHint() {
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  if (!isIos || isStandalone) return;
  if (localStorage.getItem('iosInstallatieHintVerborgen') === '1') return;

  const balk = document.createElement('div');
  balk.className = 'melding melding-info';
  balk.style.cssText = 'display:flex; align-items:center; justify-content:space-between; gap:0.75rem;';
  balk.innerHTML =
    '<span>Wil je pushmeldingen op je iPhone? Tik onderin Safari op het deel-icoon (vierkantje met pijl omhoog) en kies <strong>"Zet op beginscherm"</strong>. Open de app daarna vanaf dat icoon.</span>' +
    '<button type="button" class="link-knop" aria-label="Melding sluiten" style="font-size:1.1rem; line-height:1;">&times;</button>';
  balk.querySelector('button').addEventListener('click', () => {
    balk.remove();
    try {
      localStorage.setItem('iosInstallatieHintVerborgen', '1');
    } catch {
      // Geen localStorage beschikbaar: de melding komt dan bij een volgend bezoek terug, geen probleem.
    }
  });
  const inhoud = document.querySelector('main.inhoud');
  if (inhoud) inhoud.prepend(balk);
}

// Pushmeldingen (zoals WorkPortal): toestemming vragen mag een browser alleen
// na een klik van de gebruiker. Daarom: knop "Meldingen aanzetten" onder Mijn
// account (en een balk zolang ze nog uit staan). Bij het openen van de app
// wordt een bestaand abonnement alleen stil ververst.
window.TM = window.TM || {};
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone = () => window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
function vapidSleutel() {
  const meta = document.querySelector('meta[name="vapid-public-key"]');
  return meta && meta.content ? meta.content : '';
}
function pushOndersteund() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
async function stuurAbonnement(abonnement) {
  const resp = await fetch('/account/push/abonneren', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(abonnement.toJSON()),
  });
  if (!resp.ok) throw new Error('Opslaan van het abonnement mislukt.');
}
TM.pushStatus = async function () {
  if (!vapidSleutel()) return { tekst: 'Pushmeldingen zijn op de server nog niet ingesteld (VAPID-sleutels).', aan: false };
  if (isIos && !isStandalone()) return { tekst: 'Op iPhone/iPad werken meldingen alleen vanaf het beginscherm: tik in Safari op Deel → "Zet op beginscherm" en open de app vanaf dat icoon.', aan: false };
  if (!pushOndersteund()) return { tekst: 'Deze browser ondersteunt geen pushmeldingen.', aan: false };
  if (Notification.permission === 'denied') return { tekst: 'Meldingen zijn geblokkeerd voor deze site. Zet ze aan in de instellingen van de browser of telefoon en probeer opnieuw.', aan: false };
  const reg = await navigator.serviceWorker.ready;
  const abo = await reg.pushManager.getSubscription();
  return abo && Notification.permission === 'granted'
    ? { tekst: 'Meldingen staan aan op dit apparaat.', aan: true }
    : { tekst: 'Meldingen staan nog uit op dit apparaat.', aan: false };
};
TM.pushAan = async function (statusEl) {
  const zet = (t) => statusEl && (statusEl.textContent = t);
  try {
    const st = await TM.pushStatus();
    if (!vapidSleutel() || (isIos && !isStandalone()) || !pushOndersteund() || Notification.permission === 'denied') return zet(st.tekst);
    zet('Toestemming vragen…');
    const permissie = await Notification.requestPermission();
    if (permissie !== 'granted') return zet('Geen toestemming gegeven. Probeer het opnieuw en kies "Toestaan".');
    const reg = await navigator.serviceWorker.ready;
    let abo = await reg.pushManager.getSubscription();
    if (!abo) abo = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vapidSleutel()) });
    await stuurAbonnement(abo);
    zet('Meldingen staan aan op dit apparaat. Stuur gerust een testmelding.');
    document.querySelectorAll('.pushbalk').forEach((b) => b.remove());
  } catch (fout) {
    zet('Aanzetten mislukt: ' + (fout && fout.message ? fout.message : fout));
  }
};
TM.testPush = async function (statusEl) {
  const zet = (t) => statusEl && (statusEl.textContent = t);
  try {
    const resp = await fetch('/account/push/test', { method: 'POST', credentials: 'same-origin' });
    const data = await resp.json().catch(() => ({}));
    zet(data.bericht || (resp.ok ? 'Testmelding verstuurd.' : 'Testmelding mislukt.'));
  } catch {
    zet('Testmelding mislukt.');
  }
};
async function initPushAbonnement() {
  try {
    if (!vapidSleutel() || !pushOndersteund()) return;
    const reg = await navigator.serviceWorker.ready;
    const abo = await reg.pushManager.getSubscription();
    if (abo && Notification.permission === 'granted') {
      await stuurAbonnement(abo); // stil verversen
      return;
    }
    // Nog niet aan: een balk met een knop (een klik is nodig voor de toestemming).
    if (Notification.permission === 'denied' || location.pathname.startsWith('/account')) return;
    try {
      if (localStorage.getItem('pushbalkVerborgen') === '1') return;
    } catch {}
    const inhoud = document.querySelector('main.inhoud');
    if (!inhoud) return;
    const balk = document.createElement('div');
    balk.className = 'flash info pushbalk';
    const iosTekst = isIos && !isStandalone();
    balk.innerHTML = iosTekst
      ? '<span><b>Meldingen op je iPhone?</b> Tik in Safari op Deel → <b>Zet op beginscherm</b> en open de app vanaf dat icoon. Zet ze daarna aan via Mijn account.</span><button type="button" class="pushbalk-sluit" aria-label="Sluiten">×</button>'
      : '<span><b>Meldingen staan uit.</b> Zet ze aan om direct bericht te krijgen bij nieuwe of gewijzigde ritten.</span><button type="button" class="btn primary sm pushbalk-aan">Meldingen aanzetten</button><button type="button" class="pushbalk-sluit" aria-label="Sluiten">×</button>';
    const tekst = balk.querySelector('span');
    const aan = balk.querySelector('.pushbalk-aan');
    if (aan) aan.addEventListener('click', () => TM.pushAan(tekst));
    balk.querySelector('.pushbalk-sluit').addEventListener('click', () => {
      balk.remove();
      try { localStorage.setItem('pushbalkVerborgen', '1'); } catch {}
    });
    inhoud.prepend(balk);
  } catch {
    // Stil falen: de rest van de app werkt gewoon door.
  }
}

// Knoppen op Mijn account
document.addEventListener('DOMContentLoaded', async () => {
  const stat = document.getElementById('pushstat');
  if (!stat) return;
  try {
    const st = await TM.pushStatus();
    stat.textContent = st.tekst;
  } catch {}
  const aan = document.getElementById('push-aan');
  const test = document.getElementById('push-test');
  if (aan) aan.addEventListener('click', () => TM.pushAan(stat));
  if (test) test.addEventListener('click', () => TM.testPush(stat));
});

// ---- Urenregistratie: opdrachten (opdrachtgever-segmenten) en hun stops
// toevoegen/verwijderen in het ene grote dagformulier ("Dag toevoegen" / dag
// corrigeren). Alles gebeurt client-side in de DOM; pas het opslaan van het
// hele formulier maakt het definitief - er gaat dus geen apart verzoek per
// stop of opdracht meer naar de server. Elke opdracht-blok heeft zijn eigen
// stops-lijst (via klassen, want er kunnen meerdere blokken op de pagina
// staan); elke stop draagt een verborgen "stop_opdracht_index"-veld dat
// bijhoudt bij welk opdracht-blok (0-gebaseerd, in volgorde) hij hoort - dat
// wordt hier bijgewerkt zodra opdrachten worden toegevoegd/verwijderd.
function herNummerStopsInBlok(blok, opdrachtIndex) {
  const lijst = blok.querySelector('.stops-lijst');
  if (!lijst) return;
  lijst.querySelectorAll('.stop-rij').forEach((rij, i) => {
    const label = rij.querySelector('.stop-volgnummer');
    if (label) label.textContent = String(i + 1);
    const indexVeld = rij.querySelector('.stop-opdracht-index');
    if (indexVeld) indexVeld.value = String(opdrachtIndex);
  });
}

function herNummerOpdrachten() {
  document.querySelectorAll('.opdrachten-lijst .opdracht-blok').forEach((blok, i) => {
    const label = blok.querySelector('.opdracht-volgnummer');
    if (label) label.textContent = String(i + 1);
    herNummerStopsInBlok(blok, i);
  });
}

document.addEventListener('click', (event) => {
  const opdrachtToevoegKnop = event.target.closest('.opdracht-toevoegen-knop');
  if (opdrachtToevoegKnop) {
    const sjabloon = document.querySelector('.opdracht-blok-sjabloon');
    const lijst = document.querySelector('.opdrachten-lijst');
    if (sjabloon && lijst) {
      lijst.appendChild(sjabloon.content.cloneNode(true));
      herNummerOpdrachten();
    }
    return;
  }
  const opdrachtVerwijderKnop = event.target.closest('.opdracht-verwijderen-knop');
  if (opdrachtVerwijderKnop) {
    const blok = opdrachtVerwijderKnop.closest('.opdracht-blok');
    if (blok) {
      blok.remove();
      herNummerOpdrachten();
    }
    return;
  }
  const toevoegKnop = event.target.closest('.stop-toevoegen-knop');
  if (toevoegKnop) {
    const blok = toevoegKnop.closest('.opdracht-blok');
    if (!blok) return;
    const sjabloon = blok.querySelector('.stop-rij-sjabloon');
    const lijst = blok.querySelector('.stops-lijst');
    if (sjabloon && lijst) {
      lijst.appendChild(sjabloon.content.cloneNode(true));
      const opdrachtIndex = Array.from(document.querySelectorAll('.opdrachten-lijst .opdracht-blok')).indexOf(blok);
      herNummerStopsInBlok(blok, opdrachtIndex);
    }
    return;
  }
  const verwijderKnop = event.target.closest('.stop-verwijderen-knop');
  if (verwijderKnop) {
    const rij = verwijderKnop.closest('.stop-rij');
    const blok = verwijderKnop.closest('.opdracht-blok');
    if (rij) {
      rij.remove();
      if (blok) {
        const opdrachtIndex = Array.from(document.querySelectorAll('.opdrachten-lijst .opdracht-blok')).indexOf(blok);
        herNummerStopsInBlok(blok, opdrachtIndex);
      }
    }
  }
});

document.addEventListener('DOMContentLoaded', herNummerOpdrachten);

// ---------------------------------------------------------------------------
// Nieuwe relatie in een klein pop-upvenster (V24): de belangrijkste
// bedrijfsgegevens invullen zonder de pagina te verlaten. Geeft {id, naam}
// terug, of null bij annuleren.
// ---------------------------------------------------------------------------
window.openKlantPopup = function (naamVooraf, soort) {
  soort = soort === 'leverancier' ? 'leverancier' : 'klant';
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'klantpopup';
    dlg.innerHTML =
      '<form method="dialog" class="form vrij">' +
      '<div class="klantpopup-kop"><h2>' + (soort === 'leverancier' ? 'Nieuwe leverancier' : 'Nieuwe klant') + '</h2><button type="button" class="klantpopup-sluit" aria-label="Sluiten">×</button></div>' +
      '<div class="melding melding-fout" hidden></div>' +
      '<div class="fgrid">' +
      '<label class="f breed adreszoek-label">Zoek bedrijf of adres (Google Maps)<input type="search" data-adres-zoek="klant" placeholder="Typ bedrijfsnaam of adres…"></label>' +
      '<label class="f breed">Bedrijfsnaam<input type="text" name="naam" required maxlength="120"></label>' +
      '<label class="f breed">Adres (straat en huisnummer)<input type="text" name="adres" maxlength="300"></label>' +
      '<label class="f">Postcode<input type="text" name="postcode" maxlength="12"></label>' +
      '<label class="f">Plaats<input type="text" name="plaats" maxlength="80"></label>' +
      '<label class="f">Land<select name="land">' +
      [['NL', 'Nederland'], ['BE', 'België'], ['DE', 'Duitsland'], ['FR', 'Frankrijk'], ['LU', 'Luxemburg'], ['IT', 'Italië'], ['ES', 'Spanje'], ['AT', 'Oostenrijk'], ['PL', 'Polen'], ['CZ', 'Tsjechië'], ['DK', 'Denemarken'], ['SE', 'Zweden'], ['GB', 'Verenigd Koninkrijk'], ['CH', 'Zwitserland'], ['NO', 'Noorwegen']]
        .map(([k, l]) => '<option value="' + k + '">' + l + '</option>')
        .join('') +
      '</select></label>' +
      '<label class="f">Taal van facturen<select name="taal"><option value="nl">Nederlands</option><option value="de">Deutsch</option><option value="en">English</option><option value="fr">Français</option></select></label>' +
      '<label class="f">Telefoon<input type="tel" name="telefoon" maxlength="40"></label>' +
      '<label class="f">E-mail (ook voor facturen)<input type="email" name="email" maxlength="200"></label>' +
      '<label class="f">Website<input type="text" name="website" maxlength="300" placeholder="www.bedrijf.nl"></label>' +
      '<label class="f">Btw-nummer<input type="text" name="btw_nummer" maxlength="30" placeholder="NL123456789B01"></label>' +
      '<label class="f">KvK-nummer<input type="text" name="kvk_nummer" maxlength="20"></label>' +
      '<div class="f nummers-ophalen"><button type="button" class="btn" data-nummers-ophalen>KvK, btw en e-mail ophalen</button><span class="adreszoek-melding" data-nummers-melding></span></div>' +
      '</div>' +
      '<p class="muted small" style="margin:0">Overige gegevens (factuurgegevens, contactpersonen, tarieven) vul je later aan op de relatiepagina.</p>' +
      '<div class="knoppenrij"><button type="submit" class="btn primary">Relatie aanmaken</button><button type="button" class="btn ghost klantpopup-annuleer">Annuleren</button></div>' +
      '</form>';
    document.body.appendChild(dlg);
    if (window.initAdresZoek) window.initAdresZoek(dlg);
    const form = dlg.querySelector('form');
    const fout = dlg.querySelector('.melding-fout');
    const naam = form.elements.naam;
    naam.value = naamVooraf || '';
    const zoekVeld = dlg.querySelector('[data-adres-zoek]');
    if (zoekVeld && naamVooraf) {
      zoekVeld.value = naamVooraf;
      setTimeout(() => zoekVeld.dispatchEvent(new Event('input', { bubbles: true })), 60);
    }
    // Taal volgt het land (aan te passen).
    form.elements.land.addEventListener('change', () => {
      const l = form.elements.land.value;
      form.elements.taal.value = l === 'NL' || l === 'BE' ? 'nl' : l === 'DE' || l === 'AT' || l === 'CH' ? 'de' : l === 'FR' || l === 'LU' ? 'fr' : 'en';
    });
    let klaar = false;
    const sluit = (waarde) => {
      if (klaar) return;
      klaar = true;
      dlg.close();
      dlg.remove();
      resolve(waarde);
    };
    dlg.querySelector('.klantpopup-sluit').addEventListener('click', () => sluit(null));
    dlg.querySelector('.klantpopup-annuleer').addEventListener('click', () => sluit(null));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); sluit(null); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!naam.value.trim()) { naam.focus(); return; }
      const knop = form.querySelector('button[type="submit"]');
      knop.disabled = true;
      fout.hidden = true;
      const data = {};
      ['naam', 'adres', 'postcode', 'plaats', 'land', 'taal', 'telefoon', 'email', 'btw_nummer', 'kvk_nummer', 'website'].forEach((k) => (data[k] = form.elements[k].value));
      data.type = soort;
      try {
        const resp = await fetch('/planner/klanten/snel', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        const res = await resp.json().catch(() => ({}));
        if (!resp.ok || !res.id) throw new Error(res.fout || 'Aanmaken mislukt.');
        sluit({ id: res.id, naam: res.naam, bestond: !!res.bestond });
      } catch (err) {
        fout.textContent = err.message || 'Aanmaken mislukt.';
        fout.hidden = false;
        knop.disabled = false;
      }
    });
    dlg.showModal();
    setTimeout(() => (naam.value ? form.elements.adres : dlg.querySelector('[data-adres-zoek]') || naam).focus(), 30);
  });
};
document.addEventListener('click', async (e) => {
  const knop = e.target.closest('[data-klant-nieuw]');
  if (!knop) return;
  e.preventDefault();
  const r = await window.openKlantPopup('', knop.getAttribute('data-klant-nieuw'));
  if (r) window.location.href = '/planner/klanten/' + encodeURIComponent(r.id);
});

// ---------------------------------------------------------------------------
// Zoekveld bij het kiezen van een klant / opdrachtgever. Het gewone
// keuzemenu blijft (verborgen) bestaan voor het formulier; daaroverheen komt
// een zoekveld met een lijst. Wie klanten mag bewerken (meta
// tm-klant-aanmaken), kan vanuit dezelfde lijst direct een nieuwe klant
// aanmaken. Werkt ook voor opdrachtblokken die later worden toegevoegd.
// ---------------------------------------------------------------------------
(function () {
  const SELECTOR = 'select[name="klant_id"], select[name="opdracht_klant_id"]';
  const magAanmaken = !!document.querySelector('meta[name="tm-klant-aanmaken"]');
  const verwerkt = new WeakSet();

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function normaal(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  }

  // Een nieuwe klant ook in alle andere klantkeuzes op de pagina zetten.
  function voegOveralToe(id, naam) {
    const lijsten = [...document.querySelectorAll(SELECTOR)];
    document.querySelectorAll('template').forEach((t) => lijsten.push(...t.content.querySelectorAll(SELECTOR)));
    lijsten.forEach((sel) => {
      if (![...sel.options].some((o) => o.value === id)) {
        const opt = new Option(naam, id);
        const na = [...sel.options].find((o) => o.value && o.text.localeCompare(naam, 'nl') > 0);
        sel.insertBefore(opt, na || null);
      }
    });
  }

  const ICOON = {
    zoek: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>',
    pijl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    wis: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    vink: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  };
  function initialen(naam) {
    const d = String(naam).trim().split(/\s+/);
    return ((d[0] || '')[0] || '').toUpperCase() + (d.length > 1 ? (d[d.length - 1][0] || '').toUpperCase() : '');
  }
  function markeerTekst(tekst, q) {
    if (!q) return esc(tekst);
    const i = normaal(tekst).indexOf(q);
    if (i < 0) return esc(tekst);
    return esc(tekst.slice(0, i)) + '<b>' + esc(tekst.slice(i, i + q.length)) + '</b>' + esc(tekst.slice(i + q.length));
  }

  function verbeter(select) {
    if (verwerkt.has(select) || select.closest('template')) return;
    verwerkt.add(select);
    select.style.display = 'none';

    const wrap = document.createElement('div');
    wrap.className = 'klantzoek';
    wrap.innerHTML =
      `<div class="klantzoek-veld"><span class="kz-ico">${ICOON.zoek}</span>` +
      '<input type="text" autocomplete="off" role="combobox" aria-expanded="false" spellcheck="false">' +
      `<button type="button" class="kz-wis" aria-label="Keuze wissen" hidden>${ICOON.wis}</button>` +
      `<span class="kz-pijl">${ICOON.pijl}</span></div>` +
      '<div class="klantzoek-lijst" role="listbox" hidden></div>' +
      (magAanmaken ? `<button type="button" class="kz-nieuw" title="Nieuwe relatie aanmaken" aria-label="Nieuwe relatie aanmaken">${ICOON.plus}</button>` : '');
    if (magAanmaken) wrap.classList.add('met-plus');
    select.insertAdjacentElement('afterend', wrap);
    const invoer = wrap.querySelector('input');
    const lijst = wrap.querySelector('.klantzoek-lijst');
    const wis = wrap.querySelector('.kz-wis');
    const leegOptie = [...select.options].find((o) => !o.value);
    invoer.placeholder = leegOptie ? leegOptie.text.replace(/^—\s*|\s*—$/g, '') : 'Kies een klant';
    let actiefIndex = -1;
    let items = [];

    function toonGekozen() {
      const o = select.options[select.selectedIndex];
      const gekozen = !!(o && o.value);
      invoer.value = gekozen ? o.text : '';
      wrap.classList.toggle('heeft-waarde', gekozen);
      wis.hidden = !(gekozen && leegOptie);
    }
    function sluit() {
      lijst.hidden = true;
      wrap.classList.remove('open');
      invoer.setAttribute('aria-expanded', 'false');
      toonGekozen();
    }
    function kies(waarde) {
      select.value = waarde;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      sluit();
    }
    function bouw(zoekterm) {
      const ruw = (zoekterm === undefined ? invoer.value : zoekterm).trim();
      const q = normaal(ruw);
      const opties = [...select.options].filter((o) => o.value);
      const gevonden = q ? opties.filter((o) => normaal(o.text).includes(q)) : opties;
      items = [];
      let html = `<div class="kz-kop">${q ? `${gevonden.length} gevonden` : 'Klanten'}</div><div class="kz-items">`;
      if (leegOptie && !q) {
        items.push({ type: 'kies', waarde: '' });
        html += `<div class="klantzoek-item geen" data-i="0"><span class="kz-av kz-av-leeg">–</span><span class="kz-naam">${esc(leegOptie.text.replace(/^—\s*|\s*—$/g, ''))}</span></div>`;
      }
      gevonden.slice(0, 60).forEach((o) => {
        items.push({ type: 'kies', waarde: o.value });
        const gekozen = o.value === select.value;
        html += `<div class="klantzoek-item${gekozen ? ' gekozen' : ''}" data-i="${items.length - 1}" role="option" aria-selected="${gekozen}">` +
          `<span class="kz-av">${esc(initialen(o.text))}</span><span class="kz-naam">${markeerTekst(o.text, q)}</span>${gekozen ? `<span class="kz-vink">${ICOON.vink}</span>` : ''}</div>`;
      });
      if (!gevonden.length && q) html += `<div class="klantzoek-niets">Geen klant gevonden voor “${esc(ruw)}”.</div>`;
      html += '</div>';
      const exact = opties.some((o) => normaal(o.text) === q);
      if (magAanmaken && q && !exact) {
        items.push({ type: 'nieuw', naam: ruw });
        html += `<div class="klantzoek-item nieuw" data-i="${items.length - 1}"><span class="kz-plus">${ICOON.plus}</span>` +
          `<span class="kz-naam"><b>Nieuwe klant aanmaken</b><small>“${esc(ruw)}”</small></span></div>`;
      }
      lijst.innerHTML = html;
      actiefIndex = -1;
      lijst.hidden = false;
      wrap.classList.add('open');
      invoer.setAttribute('aria-expanded', 'true');
    }
    function markeer() {
      lijst.querySelectorAll('.klantzoek-item').forEach((el) => el.classList.toggle('actief', Number(el.dataset.i) === actiefIndex));
      const el = lijst.querySelector(`.klantzoek-item[data-i="${actiefIndex}"]`);
      if (el) el.scrollIntoView({ block: 'nearest' });
    }
    async function maakAan(naam) {
      sluit();
      invoer.blur();
      const data = await window.openKlantPopup(naam || '');
      if (!data) return;
      voegOveralToe(data.id, data.naam);
      kies(data.id);
    }
    if (magAanmaken) wrap.querySelector('.kz-nieuw').addEventListener('click', () => maakAan(''));
    function voerUit(item) {
      if (!item) return;
      if (item.type === 'nieuw') maakAan(item.naam);
      else kies(item.waarde);
    }

    invoer.addEventListener('focus', () => {
      invoer.select();
      bouw(''); // bij openen de hele lijst tonen; typen filtert
    });
    invoer.addEventListener('input', () => bouw());
    invoer.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (lijst.hidden) bouw(''); actiefIndex = Math.min(items.length - 1, actiefIndex + 1); markeer(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); actiefIndex = Math.max(0, actiefIndex - 1); markeer(); }
      else if (e.key === 'Enter') {
        if (!lijst.hidden) {
          e.preventDefault();
          const eerste = items.findIndex((i) => i.type === 'kies' && i.waarde);
          voerUit(items[actiefIndex >= 0 ? actiefIndex : eerste >= 0 ? eerste : 0]);
        }
      } else if (e.key === 'Escape') { sluit(); invoer.blur(); }
    });
    lijst.addEventListener('mousedown', (e) => {
      const el = e.target.closest('.klantzoek-item');
      e.preventDefault(); // focus in het zoekveld houden
      if (el) voerUit(items[Number(el.dataset.i)]);
    });
    wrap.querySelector('.kz-pijl').addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (lijst.hidden) invoer.focus(); else { sluit(); invoer.blur(); }
    });
    wis.addEventListener('mousedown', (e) => { e.preventDefault(); kies(''); });
    invoer.addEventListener('blur', () => setTimeout(() => { if (!wrap.contains(document.activeElement)) sluit(); }, 120));
    select.addEventListener('change', toonGekozen);
    toonGekozen();
  }

  function verbeterAlles(root) {
    (root.querySelectorAll ? root : document).querySelectorAll(SELECTOR).forEach(verbeter);
    if (root.matches && root.matches(SELECTOR)) verbeter(root);
  }
  document.addEventListener('DOMContentLoaded', () => {
    verbeterAlles(document);
    new MutationObserver((mut) => mut.forEach((m) => m.addedNodes.forEach((n) => n.nodeType === 1 && verbeterAlles(n)))).observe(document.body, {
      childList: true,
      subtree: true,
    });
  });
})();

// ---------------------------------------------------------------------------
// Tabellen op de telefoon als kaartjes: elke cel krijgt het kopje van zijn
// kolom als label (data-label); de CSS toont op smalle schermen per regel
// "label … waarde". De eerste kolom is de titel van het kaartje.
// ---------------------------------------------------------------------------
function maakTabellenMobiel(root) {
  (root || document).querySelectorAll('main table:not(.calc-table):not([data-mobiel])').forEach((tabel) => {
    const koppen = [...tabel.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    if (koppen.length < 3) return;
    tabel.setAttribute('data-mobiel', '1');
    tabel.classList.add('mobiel-kaarten');
    tabel.querySelectorAll('tbody tr, tfoot tr').forEach((tr) => {
      let kolom = 0;
      [...tr.children].forEach((td) => {
        const span = Number(td.getAttribute('colspan') || 1);
        if (span >= koppen.length - 1) td.classList.add('mk-breed');
        else td.setAttribute('data-label', koppen[kolom] || '');
        if (td.textContent.trim().length <= 10 && !td.querySelector('form,.knop,.btn')) td.classList.add('mk-kort');
        if (/^[—–-]?$/.test(td.textContent.trim()) && !td.querySelector('input,select,button,a,img')) td.classList.add('mk-leeg');
        kolom += span;
      });
    });
  });
}
document.addEventListener('DOMContentLoaded', () => maakTabellenMobiel(document));


// ---------------------------------------------------------------------------
// Ritformulier: stops toevoegen, verwijderen en in volgorde zetten.
// ---------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  const lijst = document.querySelector('[data-ritstops]');
  if (!lijst) return;
  const sjabloon = document.querySelector('template[data-ritstop-sjabloon]');
  const nummer = () => lijst.querySelectorAll('[data-ritstop]').forEach((rij, i) => {
    const nr = rij.querySelector('[data-ritstop-nr]');
    if (nr) nr.textContent = String(i + 1);
  });
  nummer();
  const knopToevoegen = document.querySelector('[data-ritstop-toevoegen]');
  if (knopToevoegen && sjabloon) {
    knopToevoegen.addEventListener('click', () => {
      lijst.appendChild(sjabloon.content.cloneNode(true));
      nummer();
      const nieuw = lijst.lastElementChild && lijst.lastElementChild.querySelector('[name="stop_naam"]');
      if (nieuw) nieuw.focus();
    });
  }
  lijst.addEventListener('click', (e) => {
    const rij = e.target.closest('[data-ritstop]');
    if (!rij) return;
    if (e.target.closest('[data-ritstop-weg]')) {
      if (lijst.querySelectorAll('[data-ritstop]').length > 1) rij.remove();
      else rij.querySelectorAll('input:not([type=hidden])').forEach((el) => (el.value = ''));
    } else if (e.target.closest('[data-ritstop-op]') && rij.previousElementSibling) {
      lijst.insertBefore(rij, rij.previousElementSibling);
    } else if (e.target.closest('[data-ritstop-neer]') && rij.nextElementSibling) {
      lijst.insertBefore(rij.nextElementSibling, rij);
    } else return;
    nummer();
  });
});

// Urenregistratie: activiteit kiezen met één tik (vult het veld Activiteit).
document.addEventListener('click', (e) => {
  const knop = e.target.closest('[data-zet-activiteit]');
  if (!knop) return;
  const form = knop.closest('form');
  const veld = form && form.querySelector('input[name="activiteit"]');
  if (!veld) return;
  veld.value = knop.getAttribute('data-zet-activiteit');
  form.querySelectorAll('[data-zet-activiteit]').forEach((b) => b.classList.toggle('active', b === knop));
  const plaats = form.querySelector('input[name="plaats"]');
  if (plaats && !plaats.value) plaats.focus();
});

// ---- Pin-knop "huidige locatie" -------------------------------------------
// Elk veld met data-locatie krijgt rechts een pin-knopje. Tik → GPS-positie van
// de telefoon → server zoekt de plaats op → plaats wordt ingevuld.
(function () {
  const PIN =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>';

  function melding(wrap, tekst, fout) {
    let el = wrap.parentNode.querySelector(':scope > .locatie-melding');
    if (!el) {
      el = document.createElement('div');
      el.className = 'locatie-melding';
      wrap.insertAdjacentElement('afterend', el);
    }
    el.textContent = tekst || '';
    el.classList.toggle('fout', !!fout);
    el.hidden = !tekst;
  }

  function haalLocatie(input, knop, wrap) {
    if (!('geolocation' in navigator) || !window.isSecureContext) {
      melding(wrap, 'Locatie bepalen kan alleen via de beveiligde (https) app.', true);
      return;
    }
    knop.classList.add('bezig');
    knop.disabled = true;
    melding(wrap, 'Locatie bepalen…');
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const { latitude, longitude } = pos.coords;
          const r = await fetch(`/chauffeur/locatie?lat=${latitude.toFixed(6)}&lon=${longitude.toFixed(6)}`, { credentials: 'same-origin' });
          const data = await r.json().catch(() => ({}));
          if (!r.ok || !data.plaats) throw new Error(data.fout || 'Locatie opzoeken mislukt.');
          input.value = data.plaats;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          melding(wrap, data.adres && data.adres !== data.plaats ? data.adres : '');
        } catch (e) {
          melding(wrap, e.message || 'Locatie opzoeken mislukt. Typ de plaats zelf in.', true);
        } finally {
          knop.classList.remove('bezig');
          knop.disabled = false;
        }
      },
      (err) => {
        knop.classList.remove('bezig');
        knop.disabled = false;
        const teksten = {
          1: 'Geen toestemming voor je locatie. Zet locatie aan voor deze app in de instellingen van je telefoon/browser.',
          2: 'Je locatie kon niet worden bepaald. Staat GPS/locatie aan?',
          3: 'Het duurde te lang om je locatie te bepalen. Probeer het nog eens.',
        };
        melding(wrap, teksten[err.code] || 'Locatie bepalen mislukt.', true);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
    );
  }

  function maakPin(input) {
    if (input.closest('.locatie-veld') || input.closest('template')) return;
    const wrap = document.createElement('span');
    wrap.className = 'locatie-veld';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const knop = document.createElement('button');
    knop.type = 'button';
    knop.className = 'locatie-knop';
    knop.title = 'Huidige locatie invullen';
    knop.setAttribute('aria-label', 'Huidige locatie invullen');
    knop.innerHTML = PIN;
    wrap.appendChild(knop);
    knop.addEventListener('click', () => haalLocatie(input, knop, wrap));
  }
  document.querySelectorAll('input[data-locatie]').forEach(maakPin);
  // Ook velden die later worden toegevoegd (+ Stop / + Opdracht toevoegen).
  new MutationObserver((lijst) => {
    for (const m of lijst) {
      m.addedNodes.forEach((n) => {
        if (n.nodeType !== 1) return;
        if (n.matches && n.matches('input[data-locatie]')) maakPin(n);
        n.querySelectorAll && n.querySelectorAll('input[data-locatie]').forEach(maakPin);
      });
    }
  }).observe(document.body, { childList: true, subtree: true });
})();

// ---- Vergrendeling bewaken ---------------------------------------------------
// Een telefoon toont bij het terugkeren naar de app vaak de oude pagina uit het
// geheugen. Daarom checken we bij terugkeren (en als de tijd om is) of de app
// nog ontgrendeld is; zo niet, dan direct naar het pincodescherm, i.p.v. dat
// de eerstvolgende tik pas mislukt.
(function () {
  if (/^\/(login|pin)(\/|$)/.test(location.pathname)) return;
  if (!document.querySelector('.bottomnav, .sidebar, .mobile-top')) return;
  let timer = null;
  let bezig = false;
  function naarPin() {
    const terug = location.pathname + location.search;
    location.replace('/login?volgende=' + encodeURIComponent(terug));
  }
  async function controleer() {
    if (bezig) return;
    bezig = true;
    try {
      const r = await fetch('/sessie/status', { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) return;
      const s = await r.json();
      if (!s.ontgrendeld) return naarPin();
      clearTimeout(timer);
      // Net na het verlopen nogmaals kijken (gebruik verlengt de tijd op de server).
      timer = setTimeout(controleer, Math.min(s.resterendMs + 2000, 2147483000));
    } catch {
      /* geen verbinding: niets doen, de server beslist bij de volgende actie */
    } finally {
      bezig = false;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') controleer();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) controleer();
  });
  window.addEventListener('focus', controleer);
  controleer();
})();

// ---- Beheer → Rechten per functierol (tabbladen per rol, niveaus koppelen) ----
(function(){
  var form = document.getElementById('rightsform');
  if (!form) return;
  function count(){
    document.querySelectorAll('[data-count]').forEach(function(el){
      var p = document.querySelector('[data-panel="'+el.getAttribute('data-count')+'"]');
      var n = 0; p.querySelectorAll('[data-row]').forEach(function(row){ if (row.querySelector('input:checked')) n++; });
      el.textContent = n + ' module' + (n === 1 ? '' : 's');
    });
  }
  document.querySelectorAll('.rolebtn').forEach(function(b){
    b.addEventListener('click', function(){
      var id = b.getAttribute('data-role');
      document.querySelectorAll('.rolebtn').forEach(function(x){ x.classList.toggle('active', x === b); });
      document.querySelectorAll('.rolepanel').forEach(function(p){ p.classList.toggle('hidden', p.getAttribute('data-panel') !== id); });
      document.getElementById('active_role').value = id;
    });
  });
  form.addEventListener('change', function(e){
    var cb = e.target; if (!cb.hasAttribute('data-lvl')) return;
    var lvl = +cb.getAttribute('data-lvl'), row = cb.closest('[data-row]');
    row.querySelectorAll('input[data-lvl]').forEach(function(o){
      var l = +o.getAttribute('data-lvl');
      if (cb.checked && l < lvl) o.checked = true;
      if (!cb.checked && l > lvl) o.checked = false;
    });
    count();
  });
  count();
})();

// ---- Facturatie: regel toevoegen, bedrag live, alles aanvinken ----
(function () {
  const sjabloon = document.querySelector('template[data-regel-sjabloon]');
  const tbody = document.querySelector('[data-regels]');
  const getal = (v) => {
    const t = String(v || '').trim();
    const n = parseFloat(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : /^-?\d{1,3}(\.\d{3})+$/.test(t) ? t.replace(/\./g, '') : t);
    return Number.isFinite(n) ? n : 0;
  };
  const euro = (n) => '€ ' + n.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function herbereken(rij) {
    const cel = rij.querySelector('[data-regelbedrag]');
    if (!cel) return;
    const a = rij.querySelector('[name="regel_aantal"]');
    const p = rij.querySelector('[name="regel_prijs"]');
    if (a && p) cel.textContent = euro(Math.round(getal(a.value) * getal(p.value) * 100) / 100);
  }
  if (tbody) {
    tbody.addEventListener('input', (e) => {
      const rij = e.target.closest('tr');
      if (rij && /regel_(aantal|prijs)/.test(e.target.name)) herbereken(rij);
    });
  }
  document.addEventListener('click', (e) => {
    const knop = e.target.closest('[data-regel-toevoegen]');
    if (knop && sjabloon && tbody) {
      tbody.appendChild(sjabloon.content.cloneNode(true));
      const nieuw = tbody.lastElementChild;
      if (nieuw) {
        const oms = nieuw.querySelector('textarea');
        if (oms) oms.focus();
      }
    }
  });
  document.addEventListener('change', (e) => {
    if (!e.target.matches('input[data-alles]')) return;
    const tabel = e.target.closest('table');
    if (tabel) tabel.querySelectorAll('tbody input[type="checkbox"]').forEach((c) => (c.checked = e.target.checked));
  });
})();
document.querySelectorAll('.factuurregels-tabel textarea').forEach((t) => {
  const pas = () => { t.style.height = 'auto'; t.style.height = Math.min(160, t.scrollHeight + 2) + 'px'; };
  pas();
  t.addEventListener('input', pas);
});

// ---- Ritformulier: vast bedrag of regie (velden tonen/verbergen) ----
(function () {
  const blok = document.querySelector('[data-prijskeuze]');
  if (!blok) return;
  const pas = () => {
    const gekozen = (blok.querySelector('input[name="prijs_type"]:checked') || {}).value || 'vast';
    const soort = (blok.querySelector('input[name="regie_soort"]:checked') || {}).value || 'uur';
    const sleutels = gekozen === 'regie' ? ['regie', 'regie-' + soort] : [gekozen];
    blok.querySelectorAll('[data-alleen]').forEach((el) => {
      const aan = el.getAttribute('data-alleen').split(/\s+/).some((k) => sleutels.indexOf(k) >= 0);
      el.hidden = !aan;
      (el.matches('input, select, textarea') ? [el] : el.querySelectorAll('input, select, textarea')).forEach((i) => (i.disabled = !aan));
    });
  };
  blok.addEventListener('change', pas);
  pas();
})();

// ---- Documenten scannen op een rit ----
// Elke foto wordt in de browser recht gezet, verkleind (max. 2000 px) en iets
// contrastrijker gemaakt, zodat een CMR goed leesbaar en klein blijft. Alle
// pagina's gaan in één keer naar de server, die er één PDF van maakt.
(function () {
  const form = document.querySelector('[data-scanform]');
  if (!form || !window.fetch || !window.FormData) return;
  const lijst = form.querySelector('[data-scan-paginas]');
  const knop = form.querySelector('[data-scan-opslaan]');
  const paginas = [];

  function laadBeeld(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => laadViaImg(file));
    }
    return laadViaImg(file);
  }
  function laadViaImg(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(url), 1000); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('foto')); };
      img.src = url;
    });
  }
  async function verwerk(file) {
    if (!/^image\//.test(file.type) || /heic|heif/i.test(file.type)) return file;
    try {
      const beeld = await laadBeeld(file);
      const bw = beeld.width;
      const bh = beeld.height;
      const schaal = Math.min(1, 2000 / Math.max(bw, bh));
      const c = document.createElement('canvas');
      c.width = Math.round(bw * schaal);
      c.height = Math.round(bh * schaal);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      if ('filter' in ctx) ctx.filter = 'contrast(1.15) brightness(1.04)';
      ctx.drawImage(beeld, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
      if (!blob) return file;
      return new File([blob], 'pagina.jpg', { type: 'image/jpeg' });
    } catch (e) {
      return file;
    }
  }
  function teken() {
    lijst.innerHTML = '';
    lijst.hidden = !paginas.length;
    paginas.forEach((p, i) => {
      const vak = document.createElement('div');
      vak.className = 'scan-pagina';
      if (!p.url) {
        // PDF, Excel, Word of e-mail: een tegel met het bestandstype.
        const s = document.createElement('span');
        s.className = 'scan-pdf';
        const ext = ((p.file.name || '').match(/\.([a-z0-9]{1,5})$/i) || [, 'PDF'])[1].toUpperCase();
        s.textContent = p.type === 'application/pdf' ? 'PDF' : ext;
        s.title = p.file.name || '';
        vak.appendChild(s);
      } else {
        const img = document.createElement('img');
        img.alt = 'Pagina ' + (i + 1);
        img.src = p.url;
        vak.appendChild(img);
      }
      const nr = document.createElement('b');
      nr.textContent = String(i + 1);
      vak.appendChild(nr);
      const weg = document.createElement('button');
      weg.type = 'button';
      weg.className = 'scan-weg';
      weg.setAttribute('aria-label', 'Pagina ' + (i + 1) + ' weghalen');
      weg.textContent = '×';
      weg.addEventListener('click', () => {
        if (p.url) URL.revokeObjectURL(p.url);
        paginas.splice(i, 1);
        teken();
      });
      vak.appendChild(weg);
      lijst.appendChild(vak);
    });
    knop.textContent = paginas.length
      ? 'Document opslaan (' + paginas.length + (paginas.every((p) => p.url) ? (paginas.length === 1 ? ' pagina)' : " pagina's)") : paginas.length === 1 ? ' bestand)' : ' bestanden)')
      : 'Document opslaan';
  }
  form.querySelectorAll('[data-scan-invoer]').forEach((invoer) => {
    invoer.addEventListener('change', async () => {
      const files = Array.from(invoer.files || []);
      invoer.value = '';
      knop.disabled = true;
      knop.textContent = 'Foto verwerken…';
      for (const f of files) {
        const klaar = await verwerk(f);
        paginas.push({ file: klaar, type: klaar.type, url: /^image\//.test(klaar.type) ? URL.createObjectURL(klaar) : null });
      }
      knop.disabled = false;
      teken();
    });
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!paginas.length) {
      knop.textContent = 'Maak eerst een foto';
      setTimeout(teken, 1600);
      return;
    }
    const fd = new FormData();
    const soort = form.querySelector('input[name="soort"]:checked');
    fd.append('soort', soort ? soort.value : 'overig');
    fd.append('omschrijving', (form.querySelector('input[name="omschrijving"]') || {}).value || '');
    const zending = form.querySelector('select[name="zending_id"]');
    if (zending) fd.append('zending_id', zending.value || '');
    paginas.forEach((p, i) =>
      fd.append('bestand', p.file, p.type === 'application/pdf' ? 'document.pdf' : p.url ? 'pagina-' + (i + 1) + '.jpg' : p.file.name || 'bestand')
    );
    knop.disabled = true;
    knop.textContent = 'Opslaan…';
    try {
      const r = await fetch(form.action, { method: 'POST', body: fd, credentials: 'same-origin' });
      window.location.href = r.url || window.location.href;
    } catch (err) {
      knop.disabled = false;
      knop.textContent = 'Opslaan mislukt — probeer opnieuw';
    }
  });
})();

// Kosten: naam van de gekozen bon tonen.
document.querySelectorAll('[data-bon-invoer]').forEach((i) => {
  i.addEventListener('change', () => {
    const doel = i.closest('form').querySelector('[data-bon-naam]');
    if (doel) doel.textContent = i.files && i.files[0] ? 'Bon toegevoegd ✓' : '';
  });
});

// ---------------------------------------------------------------------------
// Adres zoeken (V25). Op invoervelden met data-adres-zoek:
//  - "klant": zoekveld voor een relatie; na een keuze worden adres, postcode,
//    plaats, land (en telefoon/naam als die nog leeg zijn) in hetzelfde
//    formulier ingevuld.
//  - "regel": laad-/losadres; de keuze komt als één regel in het veld zelf.
// De app zoekt via Google Maps (of OpenRouteService) op de server.
// ---------------------------------------------------------------------------
window.initAdresZoek = function (root) {
  (root || document).querySelectorAll('input[data-adres-zoek]:not([data-adres-klaar])').forEach((invoer) => {
    if (invoer.closest('template')) return;
    invoer.setAttribute('data-adres-klaar', '1');
    invoer.setAttribute('autocomplete', 'off');
    const modus = invoer.getAttribute('data-adres-zoek');
    const wrap = document.createElement('div');
    wrap.className = 'adreszoek';
    invoer.parentNode.insertBefore(wrap, invoer);
    wrap.appendChild(invoer);
    const lijst = document.createElement('div');
    lijst.className = 'adreszoek-lijst';
    lijst.hidden = true;
    wrap.appendChild(lijst);
    let sessie = '';
    let timer = null;
    let laatste = '';
    let items = [];
    let actief = -1;
    const nieuweSessie = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    const esc = (t) => String(t || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const sluit = () => { lijst.hidden = true; actief = -1; };
    function toon(html) { lijst.innerHTML = html; lijst.hidden = false; }
    async function zoek(q) {
      if (!sessie) sessie = nieuweSessie();
      laatste = q;
      try {
        const r = await fetch('/adres/zoek?q=' + encodeURIComponent(q) + '&s=' + encodeURIComponent(sessie), { credentials: 'same-origin' });
        const j = await r.json().catch(() => ({}));
        if (q !== laatste) return;
        if (j.actief === false) return toon('<div class="adreszoek-leeg">Adres zoeken is nog niet ingesteld.</div>');
        if (!r.ok) return toon('<div class="adreszoek-leeg">' + esc(j.fout || 'Zoeken lukt nu niet.') + '</div>');
        items = j.resultaten || [];
        actief = -1;
        if (!items.length) return toon('<div class="adreszoek-leeg">Niets gevonden.</div>');
        toon(
          items
            .map((it, i) => '<div class="adreszoek-item" data-i="' + i + '"><b>' + esc(it.titel) + '</b><small>' + esc(it.sub) + '</small></div>')
            .join('') + (j.bron ? '<div class="adreszoek-bron">' + esc(j.bron) + '</div>' : '')
        );
      } catch (e) {
        toon('<div class="adreszoek-leeg">Zoeken lukt nu niet.</div>');
      }
    }
    function zet(form, naam, waarde, alleenAlsLeeg) {
      if (!form || !waarde) return;
      const veld = form.elements[naam];
      if (!veld || veld.disabled) return;
      if (alleenAlsLeeg && veld.value.trim()) return;
      if (veld.tagName === 'SELECT') {
        if ([...veld.options].some((o) => o.value === waarde)) veld.value = waarde;
        else return;
      } else veld.value = waarde;
      veld.dispatchEvent(new Event('change', { bubbles: true }));
      veld.dispatchEvent(new Event('input', { bubbles: true }));
    }
    async function kies(i) {
      const it = items[i];
      if (!it) return;
      sluit();
      const vorig = invoer.value;
      invoer.value = 'Ophalen…';
      try {
        const r = await fetch('/adres/details?id=' + encodeURIComponent(it.id) + '&s=' + encodeURIComponent(sessie), { credentials: 'same-origin' });
        const d = await r.json();
        if (!r.ok) throw new Error(d.fout || 'mislukt');
        sessie = '';
        if (modus === 'regel') {
          invoer.value = d.regel || it.titel;
        } else {
          invoer.value = '';
          const form = invoer.form || invoer.closest('form');
          zet(form, 'naam', d.naam, true);
          zet(form, 'adres', d.adres);
          zet(form, 'postcode', d.postcode);
          zet(form, 'plaats', d.plaats);
          zet(form, 'land', d.land);
          zet(form, 'telefoon', d.telefoon, true);
          zet(form, 'website', d.website, true);
          invoer.placeholder = 'Ingevuld: ' + [d.naam, d.adres, d.plaats].filter(Boolean).join(', ');
          if (d.website) zoekNummersOpWebsite(form, d.website, d.land);
        }
      } catch (e) {
        invoer.value = vorig;
        toon('<div class="adreszoek-leeg">Adres ophalen lukt nu niet.</div>');
      }
    }
    // KvK- en btw-nummer van de website van het bedrijf (alleen als die velden nog leeg zijn).
    function melding(tekst, soort) {
      let m = wrap.parentNode.querySelector('.adreszoek-melding');
      if (!m) {
        m = document.createElement('div');
        m.className = 'adreszoek-melding';
        wrap.insertAdjacentElement('afterend', m);
      }
      m.className = 'adreszoek-melding' + (soort ? ' ' + soort : '');
      m.textContent = tekst;
    }
    async function zoekNummersOpWebsite(form, website, land) {
      if (!form || (!form.elements.kvk_nummer && !form.elements.btw_nummer)) return;
      const naamVeld = form.elements.naam;
      const plaatsVeld = form.elements.plaats;
      let host = website;
      try { host = new URL(website).hostname.replace(/^www\./, ''); } catch (e) { /* laat staan */ }
      melding('KvK, btw en e-mail zoeken op ' + host + '…');
      try {
        const r = await fetch('/adres/website?url=' + encodeURIComponent(website) + '&land=' + encodeURIComponent(land || '') + '&naam=' + encodeURIComponent(naamVeld ? naamVeld.value : '') + '&plaats=' + encodeURIComponent(plaatsVeld ? plaatsVeld.value : ''), { credentials: 'same-origin' });
        const j = await r.json();
        const gevonden = [];
        if (j.kvk) { zet(form, 'kvk_nummer', j.kvk, true); gevonden.push('KvK ' + j.kvk); }
        if (j.email) { zet(form, 'email', j.email, true); gevonden.push('e-mail ' + j.email); }
        if (j.btw) {
          zet(form, 'btw_nummer', j.btw, true);
          gevonden.push('btw ' + j.btw + (j.vies ? (j.vies.geldig ? ' (geldig volgens EU)' : ' (LET OP: niet geldig volgens EU)') : ''));
        }
        if (gevonden.length) melding('Gevonden op ' + host + ': ' + gevonden.join(', ') + '. Controleer even of het klopt.', j.vies && !j.vies.geldig ? 'let' : 'ok');
        else melding(j.fout || 'Geen KvK, btw of e-mail gevonden voor ' + host + '. Vul ze zelf in.', '');
      } catch (e) {
        melding('Website kon niet worden doorzocht.', '');
      }
    }
    invoer.addEventListener('input', () => {
      clearTimeout(timer);
      const q = invoer.value.trim();
      if (q.length < 3) return sluit();
      timer = setTimeout(() => zoek(q), 280);
    });
    invoer.addEventListener('keydown', (e) => {
      if (lijst.hidden || !items.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        actief = e.key === 'ArrowDown' ? Math.min(items.length - 1, actief + 1) : Math.max(0, actief - 1);
        lijst.querySelectorAll('.adreszoek-item').forEach((el) => el.classList.toggle('actief', Number(el.dataset.i) === actief));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        kies(actief >= 0 ? actief : 0);
      } else if (e.key === 'Escape') sluit();
    });
    lijst.addEventListener('mousedown', (e) => {
      const el = e.target.closest('.adreszoek-item');
      e.preventDefault();
      if (el) kies(Number(el.dataset.i));
    });
    invoer.addEventListener('blur', () => setTimeout(sluit, 150));
  });
};
document.addEventListener('DOMContentLoaded', () => window.initAdresZoek(document));

// Knop "KvK- en btw-nummer ophalen" (V27): zoekt op de website (of eerst via
// Google op naam + plaats) en vult lege velden in. Staat er al iets anders in,
// dan wordt dat niet overschreven maar wel gemeld.
document.addEventListener('click', async (e) => {
  const knop = e.target.closest('[data-nummers-ophalen]');
  if (!knop) return;
  e.preventDefault();
  const form = knop.closest('form');
  const melding = knop.parentNode.querySelector('[data-nummers-melding]');
  const veld = (n) => (form && form.elements[n] ? form.elements[n] : null);
  const waarde = (n) => (veld(n) ? veld(n).value.trim() : '');
  const zeg = (t, soort) => {
    if (!melding) return;
    melding.className = 'adreszoek-melding' + (soort ? ' ' + soort : '');
    melding.textContent = String(t).replace(/\.\.(\s|$)/g, '.$1');
  };
  if (!waarde('naam') && !waarde('website')) return zeg('Vul eerst de bedrijfsnaam of de website in.', 'let');
  knop.disabled = true;
  const tekst = knop.lastChild.textContent;
  knop.lastChild.textContent = 'Bezig met zoeken…';
  zeg('');
  try {
    const q = new URLSearchParams({ url: waarde('website'), naam: waarde('naam'), plaats: waarde('plaats'), land: waarde('land') });
    const r = await fetch('/adres/website?' + q.toString(), { credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (j.fout && !j.kvk && !j.btw) return zeg(j.fout, '');
    if (j.website && veld('website') && !waarde('website')) veld('website').value = j.website;
    const delen = [];
    const anders = [];
    const via = j.via || {};
    const vul = (naam, nieuw, label, sleutel) => {
      if (!nieuw || !veld(naam)) return;
      const norm = (x) => (naam === 'email' ? x.trim().toLowerCase() : x.replace(/[\s.]/g, '').toUpperCase());
      const oud = norm(waarde(naam));
      const herkomst = via[sleutel] === 'google' ? ' (via Google)' : '';
      if (!oud) { veld(naam).value = nieuw; delen.push(label + ' ' + nieuw + herkomst); }
      else if (oud !== norm(nieuw)) anders.push(label + ' ' + nieuw + herkomst);
      else delen.push(label + ' ' + nieuw + ' (klopt)');
    };
    vul('kvk_nummer', j.kvk, 'KvK', 'kvk');
    vul('btw_nummer', j.btw, 'btw', 'btw');
    vul('email', j.email, 'e-mail', 'email');
    let host = j.bron || '';
    if (!host && j.website) { try { host = new URL(j.website).hostname.replace(/^www\./, ''); } catch (x) { host = j.website; } }
    if (!j.kvk && !j.btw && !j.email) return zeg('Niets gevonden op ' + (host || 'de website') + '.', '');
    if (j.statutaireNaam) delen.push('statutaire naam ' + j.statutaireNaam);
    if (j.bronnen && j.bronnen.length && Object.values(via).includes('google')) host = (host ? host + ' en ' : '') + 'Google (' + j.bronnen.join(', ') + ')';
    const vies = j.btw && j.vies ? (j.vies.geldig ? ' Btw-nummer is geldig volgens de EU.' : ' LET OP: btw-nummer is niet geldig volgens de EU.') : '';
    zeg(
      'Gevonden via ' + host + ': ' + delen.join(', ') + (anders.length ? (delen.length ? '. ' : '') + 'Op de website staat ook ' + anders.join(', ') + ' (niet overgenomen, controleer welke klopt)' : '') + '.' + vies,
      j.vies && !j.vies.geldig ? 'let' : anders.length ? 'let' : 'ok'
    );
  } catch (err) {
    zeg('Ophalen lukt nu niet.', '');
  } finally {
    knop.disabled = false;
    knop.lastChild.textContent = tekst;
  }
});

// ---- Viewers (V32): een link naar een bestand opent in de juiste viewer ----
// Links met data-viewer (of een herkenbare extensie / data-pdf) gaan naar
// /pdf, /excel, /word, /mail of /afbeelding, met src, terug en titel.
// Ctrl-klik, Cmd-klik of de middelste muisknop slaat dit over: dan opent het
// bestand zelf in een nieuw tabblad. Een link met download=1 downloadt altijd.
(function () {
  var EXT = {
    xlsx: 'excel', xlsm: 'excel', xltx: 'excel', xltm: 'excel', csv: 'excel',
    docx: 'word', docm: 'word', dotx: 'word', dotm: 'word',
    eml: 'mail',
  };
  document.addEventListener('click', function (ev) {
    if (ev.defaultPrevented || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
    var a = ev.target.closest && ev.target.closest('a[href]');
    if (!a || a.hasAttribute('download')) return;
    var href = a.getAttribute('href') || '';
    if (href.charAt(0) !== '/' || href.charAt(1) === '/' || /[?&]download=1(&|$)/.test(href)) return;
    var viewer = a.getAttribute('data-viewer');
    if (!viewer) {
      var m = /\.([a-z0-9]{1,5})(?:$|\?)/i.exec(href.split('#')[0]);
      viewer = (m && EXT[m[1].toLowerCase()]) || (a.hasAttribute('data-pdf') ? 'pdf' : null);
    }
    if (!viewer || !/^(pdf|excel|word|mail|afbeelding)$/.test(viewer)) return;
    ev.preventDefault();
    var p = new URLSearchParams();
    p.set('src', href.split('#')[0]);
    p.set('terug', location.pathname + location.search);
    var titel = a.getAttribute('data-titel') || (a.textContent || '').trim();
    if (titel) p.set('titel', titel.slice(0, 200));
    location.href = '/' + viewer + '?' + p.toString();
  });
})();

// ---- Datum per stop en einde (V45): rit over middernacht in Dag corrigeren ----
// De datum van elke stop en van het einde volgt vanzelf uit de volgorde van de
// tijden (een tijd die "terug" gaat is de volgende dag). Pas je een datum zelf
// aan, dan blijft die staan. Gaat de tijdlijn terug in de tijd, dan meldt het
// formulier dat bij die datum.
(function () {
  var DAGEN = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
  var MAANDEN = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
  function min(t) { if (!t) return null; var p = t.split(':'); return Number(p[0]) * 60 + Number(p[1]); }
  function blokVan(el) { return el.closest('.opdracht-blok') || el.closest('.dagform-opdracht'); }
  function bereken(b, auto) {
    if (!b) return;
    // Tijdverschil t.o.v. NL (V73): rekenen in NL-tijd, datum in lokale klok.
    function tv(el) { return el ? Number(el.value) || 0 : 0; }
    function mod(a, n) { return ((a % n) + n) % n; }
    var st = min((b.querySelector('[name="opdracht_start_tijd"]') || {}).value);
    var start = st == null ? null : st - tv(b.querySelector('[name="opdracht_start_tv"]'));
    var vorige = start;
    var punten = [];
    b.querySelectorAll('.stop-rij').forEach(function (r) {
      if (r.closest('template')) return;
      var z = tv(r.querySelector('[name="stop_tv"]'));
      punten.push({ sel: r.querySelector('[data-stop-dag]'), t: min((r.querySelector('[name="stop_aankomst"]') || {}).value), tv: z });
      punten.push({ sel: r.querySelector('[data-stop-dag-vertrek]'), t: min((r.querySelector('[name="stop_vertrek"]') || {}).value), tv: z });
    });
    punten.push({ sel: b.querySelector('[data-eind-dag]'), t: min((b.querySelector('[name="opdracht_eind_tijd"]') || {}).value), tv: tv(b.querySelector('[name="opdracht_eind_tv"]')) });
    punten.forEach(function (p) {
      if (!p.sel) return;
      var fout = '';
      if (p.t != null && vorige != null) {
        var ref = p.t - p.tv;
        if (auto && !p.sel.dataset.handmatig) {
          var abs = vorige + mod(ref - vorige, 1440);
          p.sel.value = String(Math.max(0, Math.min(p.sel.options.length - 1, Math.floor((abs + p.tv) / 1440))));
        }
        var eigen = Number(p.sel.value) * 1440 + ref;
        if (eigen < vorige) fout = 'Deze tijd ligt vóór de vorige. Kies een latere datum.';
        vorige = eigen;
      }
      p.sel.setCustomValidity(fout);
      p.sel.title = fout;
    });
  }
  function labels(form) {
    var d = form && form.querySelector('input[name="datum"]');
    if (!d || !d.value) return;
    form.querySelectorAll('[data-stop-dag], [data-stop-dag-vertrek], [data-eind-dag]').forEach(function (sel) {
      Array.prototype.forEach.call(sel.options, function (o) {
        var x = new Date(d.value + 'T12:00:00Z');
        x.setUTCDate(x.getUTCDate() + Number(o.value));
        o.textContent = DAGEN[x.getUTCDay()] + ' ' + x.getUTCDate() + ' ' + MAANDEN[x.getUTCMonth()];
      });
    });
  }
  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.name) return;
    if (t.name === 'datum') return labels(t.form);
    if (t.hasAttribute('data-stop-dag') || t.hasAttribute('data-stop-dag-vertrek') || t.hasAttribute('data-eind-dag')) {
      t.dataset.handmatig = '1';
      return bereken(blokVan(t), false);
    }
    if (/^(opdracht_start_tijd|opdracht_eind_tijd|stop_aankomst|stop_vertrek|opdracht_start_tv|opdracht_eind_tv|stop_tv)$/.test(t.name)) bereken(blokVan(t), true);
  });
  // Nieuwe stop toegevoegd: labels en datum bijwerken.
  document.addEventListener('click', function (ev) {
    if (ev.target.closest && ev.target.closest('.stop-toevoegen-knop')) setTimeout(function () { var f = ev.target.closest('form'); labels(f); bereken(blokVan(ev.target), true); }, 0);
  });
  document.querySelectorAll('form.dagform').forEach(function (f) { labels(f); f.querySelectorAll('.opdracht-blok, .dagform-opdracht').forEach(function (b) { bereken(b, false); }); });
})();

// Kosten op een rit (V44): ingeklapt, maar open als je via #kosten komt.
(function () {
  if (location.hash === '#kosten') {
    var k = document.getElementById('kosten');
    if (k && k.tagName === 'DETAILS') k.open = true;
  }
})();

// "+" bij Kosten (V63): klein pop-upvenster met de kostensoorten en het formulier.
function openKostenDialoog() {
  var d = document.getElementById('kosten-dialoog');
  if (!d || typeof d.showModal !== 'function') return false;
  if (!d.open) d.showModal();
  var bedrag = d.querySelector('[name="bedrag"]');
  if (bedrag) setTimeout(function () { bedrag.focus(); }, 30);
  return true;
}
document.addEventListener('click', function (ev) {
  var knop = ev.target.closest && ev.target.closest('[data-kosten-plus]');
  if (knop) {
    ev.preventDefault();
    ev.stopPropagation();
    openKostenDialoog();
    return;
  }
  var sluit = ev.target.closest && ev.target.closest('[data-dialoog-sluit]');
  if (sluit) {
    var dlg = sluit.closest('dialog');
    if (dlg) {
      var f = dlg.querySelector('form');
      if (f) f.reset();
      dlg.close();
    }
    return;
  }
  // Klik naast het venster (op de achtergrond) sluit het ook.
  if (ev.target.tagName === 'DIALOG' && ev.target.classList.contains('kosten-dialoog')) {
    var r = ev.target.getBoundingClientRect();
    if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) ev.target.close();
  }
});
if (location.hash === '#kosten-boeken') setTimeout(openKostenDialoog, 50);

// Keuzelijst die bij wijzigen meteen het formulier verstuurt (bijv. chauffeur kiezen).
document.addEventListener('change', function (ev) {
  var t = ev.target;
  if (t && t.hasAttribute && t.hasAttribute('data-auto-submit') && t.form && t.value) t.form.submit();
});

// ---- Annuleren bij elk wijzigformulier (V54) ----
// Elk formulier met een opslaan-knop krijgt een knop "Annuleren" ernaast
// (tenzij er al een is). In een uitklapblok: wijzigingen terugdraaien en
// dichtklappen. In een pop-up: sluiten. Anders: terug naar de vorige pagina.
(function () {
  var OPSLAAN = /opslaan|wijzigingen|bijwerken|toevoegen|aanmaken|boeken|bewaren|wijzigen/i;
  function heeftAnnuleer(form) {
    var els = form.querySelectorAll('a, button');
    for (var i = 0; i < els.length; i++) if (/annuleren/i.test(els[i].textContent || '') || els[i].hasAttribute('data-annuleer')) return true;
    return false;
  }
  function terug() {
    try {
      if (document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) return history.back();
    } catch (e) { /* door naar de ouderpagina */ }
    var delen = location.pathname.replace(/\/$/, '').split('/');
    delen.pop();
    location.href = delen.join('/') || '/';
  }
  function voegToe(form) {
    if (form.dataset.geenAnnuleer !== undefined || form.method.toLowerCase() !== 'post' || heeftAnnuleer(form)) return;
    var knoppen = form.querySelectorAll('button[type="submit"], button:not([type])');
    var opslaan = null;
    for (var i = 0; i < knoppen.length; i++) {
      var k = knoppen[i];
      if (k.hasAttribute('formaction') || /danger/.test(k.className)) continue;
      if (OPSLAAN.test(k.textContent || '')) opslaan = k;
    }
    if (!opslaan) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ghost annuleer-knop' + (/\bblock\b/.test(opslaan.className) ? ' block' : '') + (/\bsm\b/.test(opslaan.className) ? ' sm' : '');
    b.setAttribute('data-annuleer', '');
    b.textContent = 'Annuleren';
    opslaan.insertAdjacentElement('afterend', b);
  }
  function alles(root) { (root || document).querySelectorAll('form').forEach(voegToe); }
  document.addEventListener('input', function (ev) { if (ev.target.form) ev.target.form.dataset.gewijzigd = '1'; });
  document.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('[data-annuleer]');
    if (!b || b.classList.contains('klantpopup-annuleer')) return;
    ev.preventDefault();
    var form = b.closest('form');
    var dlg = b.closest('dialog');
    if (dlg) return dlg.close();
    var det = form && form.closest('details');
    if (det) {
      // Toegevoegde stops/regels zijn met reset niet terug te draaien: dan herladen.
      if (form.dataset.gewijzigd && form.querySelector('.stop-rij, .opdracht-blok')) return location.reload();
      form.reset();
      delete form.dataset.gewijzigd;
      det.open = false;
      det.scrollIntoView({ block: 'nearest' });
      return;
    }
    // Een aparte wijzigpagina (…/bewerken, …/nieuw): terug. Anders blijf je op
    // de pagina en worden de wijzigingen weggegooid.
    if (/\/(bewerken|nieuw)$/.test(location.pathname)) return terug();
    location.reload();
  });
  alles();
})();

// Keuzelijst die bij elke wijziging verstuurt, ook bij een lege keuze (urenregel: geen rit).
document.addEventListener('change', function (ev) {
  var t = ev.target;
  if (t && t.hasAttribute && t.hasAttribute('data-auto-submit-leeg') && t.form) t.form.submit();
});
// Klikbare tabelregel (data-href).
document.addEventListener('click', function (ev) {
  var tr = ev.target.closest && ev.target.closest('tr[data-href]');
  if (!tr || ev.target.closest('a, button, input, select, label')) return;
  location.href = tr.getAttribute('data-href');
});

// ---- Sorteerbare tabellen (V66) ----
// <table class="sorteerbaar"> met <th data-sorteer="tekst|getal">; een cel mag
// een data-waarde hebben (bijv. ISO-datum 2026-12-14 of een bedrag) om op te sorteren.
document.addEventListener('click', function (ev) {
  var th = ev.target.closest && ev.target.closest('table.sorteerbaar th[data-sorteer]');
  if (!th) return;
  var tabel = th.closest('table');
  var tbody = tabel.tBodies[0];
  if (!tbody) return;
  var kolom = Array.prototype.indexOf.call(th.parentNode.children, th);
  var oplopend = th.getAttribute('aria-sort') !== 'ascending';
  tabel.querySelectorAll('th[data-sorteer]').forEach(function (h) { h.removeAttribute('aria-sort'); });
  th.setAttribute('aria-sort', oplopend ? 'ascending' : 'descending');
  var getal = th.getAttribute('data-sorteer') === 'getal';
  var waarde = function (tr) {
    var td = tr.children[kolom];
    if (!td) return '';
    var w = td.hasAttribute('data-waarde') ? td.getAttribute('data-waarde') : td.textContent.trim();
    if (getal) {
      var n = parseFloat(String(w).replace(/[^\d,.-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
      return isNaN(n) ? 0 : n;
    }
    return String(w).toLowerCase();
  };
  var rijen = Array.prototype.slice.call(tbody.rows);
  rijen.sort(function (a, b) {
    var x = waarde(a), y = waarde(b);
    var r = getal ? x - y : x < y ? -1 : x > y ? 1 : 0;
    return oplopend ? r : -r;
  });
  rijen.forEach(function (tr) { tbody.appendChild(tr); });
});

// ---- Tarief bij uren op een klant (V68) ----
// Alleen de tariefafspraken van de gekozen klant (en algemene) tonen; bij
// precies één wordt hij meteen gekozen.
function filterTarieven(bron) {
  var houder = bron.closest('.opdracht-blok') || bron.closest('form');
  if (!houder) return;
  var tarief = houder.querySelector('select[data-tarief-voor-klant]');
  if (!tarief) return;
  var klant = bron.value || '';
  if (bron.name === 'opdracht_kp') klant = klant.indexOf('k:') === 0 ? klant.slice(2) : '';
  var zichtbaar = [];
  var gewenst = '';
  if (tarief.hasAttribute('data-tarief-vult-rit')) {
    var pt = houder.querySelector('input[name="prijs_type"]:checked');
    gewenst = pt ? (pt.value === 'vast' ? 'rit_vast' : pt.value === 'regie' ? 'rit_regie' : 'geen') : '';
  }
  Array.prototype.forEach.call(tarief.options, function (o) {
    if (!o.value) return;
    var k = o.getAttribute('data-klant') || '';
    var wt = o.getAttribute('data-werktype') || '';
    var past = !!klant && (!k || k === klant) && (!gewenst || !wt || wt === gewenst);
    o.hidden = !past;
    o.disabled = !past;
    if (past) zichtbaar.push(o);
  });
  var gekozen = tarief.selectedOptions[0];
  if (gekozen && gekozen.disabled) tarief.value = '';
  var optioneel = tarief.hasAttribute('data-tarief-optioneel');
  if (!optioneel && !tarief.value && zichtbaar.length === 1) tarief.value = zichtbaar[0].value;
  tarief.required = !optioneel && zichtbaar.length > 1;
  var geen = houder.querySelector('[data-tarief-geen]');
  if (geen) geen.hidden = !klant || zichtbaar.length > 0;
  tarief.disabled = !optioneel && (!klant || zichtbaar.length === 0);
}
// Ritformulier: gekozen tariefafspraak vult soort en prijzen in (V68).
document.addEventListener('change', function (ev) {
  var sel = ev.target;
  if (!sel || !sel.matches || !sel.matches('select[data-tarief-vult-rit]')) return;
  var o = sel.selectedOptions[0];
  var form = sel.closest('form');
  if (!o || !o.value || !form) return;
  var nl = function (w) { return w === '' || w == null ? '' : String(Number(w).toFixed(2)).replace('.', ','); };
  var zet = function (naam, w) { var i = form.querySelector('[name="' + naam + '"]'); if (i && w !== '') i.value = w; };
  var kies = function (naam, waarde) {
    var r = form.querySelector('input[name="' + naam + '"][value="' + waarde + '"]');
    if (r && !r.checked) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); }
  };
  var type = o.getAttribute('data-type');
  var soort = { per_uur: 'uur', per_uur_en_km: 'uur_km', per_km: 'km', per_pallet: 'pallet' }[type];
  if (type === 'vast_per_rit') {
    kies('prijs_type', 'vast');
    zet('klantprijs', nl(o.getAttribute('data-vast')));
  } else if (soort) {
    kies('prijs_type', 'regie');
    kies('regie_soort', soort);
    zet('uurtarief', nl(o.getAttribute('data-uur')));
    zet('km_tarief', nl(o.getAttribute('data-km')));
    zet('pallet_tarief', nl(o.getAttribute('data-pallet')));
  }
});
document.addEventListener('change', function (ev) {
  var t = ev.target;
  if (t && t.matches && t.matches('select[data-tarief-klant], select[name="opdracht_kp"]')) filterTarieven(t);
});
document.querySelectorAll('select[data-tarief-klant], .opdracht-blok select[name="opdracht_kp"]').forEach(filterTarieven);

// Tariefafspraak wijzigen (V69): formulierregel onder de tariefregel tonen/verbergen.
document.addEventListener('click', function (ev) {
  var k = ev.target.closest && ev.target.closest('[data-tarief-wijzig]');
  if (!k) return;
  var rij = document.getElementById('tarief-wijzig-' + k.getAttribute('data-tarief-wijzig'));
  if (rij) rij.hidden = !rij.hidden;
});
// Ritformulier (V69): tarieflijst volgt Regie/Vast via het werktype.
document.addEventListener('change', function (ev) {
  var t = ev.target;
  if (!t || t.name !== 'prijs_type') return;
  var form = t.closest('form');
  var klant = form && form.querySelector('select[data-tarief-klant]');
  if (klant) filterTarieven(klant);
});

// ---- Tijdverschil van de telefoon t.o.v. Nederland (V73) ----
// Bijv. in Engeland -60. Wordt bij elke registratie (start, stop, stoppen,
// uren boeken) meegestuurd, zodat tijden in de lokale klok worden vastgelegd
// en de app toch in Nederlandse tijd rekent.
function tijdverschilTelefoon() {
  try {
    var nu = new Date();
    var p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(nu).forEach(function (x) { p[x.type] = x.value; });
    var ams = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    var lokaal = Date.UTC(nu.getFullYear(), nu.getMonth(), nu.getDate(), nu.getHours(), nu.getMinutes());
    var v = Math.round((lokaal - ams) / 60000 / 30) * 30;
    return v >= -180 && v <= 180 ? v : 0;
  } catch (e) { return 0; }
}
(function () {
  var tv = tijdverschilTelefoon();
  document.querySelectorAll('form[method="post"]').forEach(function (f) {
    var actie = f.getAttribute('action') || '';
    if (!/^\/chauffeur\/uren/.test(actie) || f.querySelector('input[name="tijdverschil"]')) return;
    var i = document.createElement('input');
    i.type = 'hidden'; i.name = 'tijdverschil'; i.value = String(tv);
    f.appendChild(i);
  });
  var m = document.querySelector('[data-tv-melding]');
  if (m && tv) {
    var u = tv / 60;
    m.textContent = 'Je telefoon staat op lokale tijd (' + (u > 0 ? '+' : '−') + Math.abs(u) + ' uur t.o.v. Nederland). Tijden worden in die tijd vastgelegd; de uren worden goed omgerekend.';
    m.hidden = false;
  }
})();

// Ritkosten (V113): diesel en AdBlue standaard niet doorbelasten.
document.addEventListener('change', function (ev) {
  var r = ev.target;
  if (!r || r.name !== 'soort' || !r.form) return;
  var vink = r.form.querySelector('[data-doorbelasten]');
  if (vink) vink.checked = !(r.value === 'diesel' || r.value === 'adblue');
});

// Zoeken per kolom bij facturen (V121): zoekt meteen tijdens het typen, zonder de pagina te herladen.
(function () {
  var form = document.getElementById('factuurzoek');
  if (!form) return;
  var timer = null;
  var teller = 0;
  function zoek() {
    var params = new URLSearchParams();
    new FormData(form).forEach(function (w, k) { if (String(w).trim() !== '' || k === 'tab') params.append(k, w); });
    var adres = '/facturatie?' + params.toString();
    var mijn = ++teller;
    fetch(adres, { credentials: 'same-origin' })
      .then(function (r) { return r.text(); })
      .then(function (html) {
        if (mijn !== teller) return; // er is al een nieuwere zoekopdracht
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var nieuw = doc.getElementById('factuur-rijen');
        var oud = document.getElementById('factuur-rijen');
        if (nieuw && oud) oud.innerHTML = nieuw.innerHTML;
        var info = doc.getElementById('kolomzoek-info');
        var infoOud = document.getElementById('kolomzoek-info');
        if (info && infoOud) infoOud.innerHTML = info.innerHTML;
        history.replaceState(null, '', adres);
        try { sessionStorage.setItem('factuurLijst', adres); } catch (e) {}
      })
      .catch(function () {});
  }
  function later() { clearTimeout(timer); timer = setTimeout(zoek, 250); }
  document.addEventListener('input', function (ev) { if (ev.target.classList && ev.target.classList.contains('kolomzoek')) later(); });
  document.addEventListener('change', function (ev) { if (ev.target.hasAttribute && ev.target.hasAttribute('data-filter-submit')) zoek(); });
  form.addEventListener('submit', function (ev) { ev.preventDefault(); zoek(); });
})();
// Lijst (tab + zoekvelden) onthouden, zodat "Terug" op de factuurkaart daar weer uitkomt.
(function () {
  try {
    if (location.pathname === '/facturatie') sessionStorage.setItem('factuurLijst', location.pathname + location.search);
    var terug = document.querySelector('[data-terug-lijst]');
    var lijst = sessionStorage.getItem('factuurLijst');
    if (terug && lijst && /^\/facturatie(\?|$)/.test(lijst)) terug.setAttribute('href', lijst);
  } catch (e) {}
})();

// Factuur onderzoeken in Reeleezee (V122): pop-up met voortgang en uitkomst.
(function () {
  var forms = document.querySelectorAll('[data-rlz-taak]');
  var dlg = document.getElementById('rlz-onderzoek-dlg');
  if (!forms.length || !dlg) return;
  var titel = document.getElementById('rlz-onderzoek-titel');
  var huidig = null;
  var lijst = dlg.querySelector('[data-rlz-stappen]');
  var uitkomst = dlg.querySelector('[data-rlz-uitkomst]');
  var pre = dlg.querySelector('[data-rlz-tekst]');
  function toon(st) {
    lijst.innerHTML = '';
    (st.stappen || []).forEach(function (t, i) {
      if (!t) return;
      var li = document.createElement('li');
      var laatste = i === st.stappen.length - 1;
      li.className = st.bezig && laatste ? 'bezig' : 'klaar';
      li.textContent = t;
      lijst.appendChild(li);
    });
    if (st.bezig && !(st.stappen || []).length) { var li = document.createElement('li'); li.className = 'bezig'; li.textContent = 'Starten…'; lijst.appendChild(li); }
    if (!st.bezig) {
      uitkomst.hidden = false;
      pre.textContent = st.fout ? 'Niet gelukt: ' + st.fout : st.tekst || '';
      pre.classList.toggle('fout', !!st.fout);
    }
  }
  function volg() {
    fetch(huidig.action, { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (st) { toon(st); if (st.bezig && dlg.open) setTimeout(volg, 700); })
      .catch(function () { if (dlg.open) setTimeout(volg, 1500); });
  }
  Array.prototype.forEach.call(forms, function (form) { form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    huidig = form;
    if (titel) titel.textContent = form.getAttribute('data-titel') || 'Bezig';
    uitkomst.hidden = true;
    pre.textContent = '';
    toon({ bezig: true, stappen: [] });
    if (!dlg.open) dlg.showModal();
    fetch(form.action, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(new FormData(form)).toString() })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        if (!x.ok && x.j && x.j.fout && x.j.fout.indexOf('loopt al') < 0) { toon({ bezig: false, stappen: [], fout: x.j.fout }); return; }
        volg();
      })
      .catch(function () { toon({ bezig: false, stappen: [], fout: 'Geen verbinding met de app.' }); });
  }); });
  dlg.addEventListener('close', function () { if (huidig && !huidig.matches('.rlz-onderzoek-form')) location.reload(); });
  var kop = dlg.querySelector('[data-rlz-kopieer]');
  if (kop) kop.addEventListener('click', function () {
    var t = pre.textContent;
    (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { kop.textContent = 'Gekopieerd ✓'; setTimeout(function () { kop.textContent = 'Kopiëren'; }, 2000); }).catch(function () {
      var r = document.createRange(); r.selectNodeContents(pre); var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
    });
  });
})();
