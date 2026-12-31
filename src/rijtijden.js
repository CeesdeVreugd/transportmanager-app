// Rijtijden (V42): signalering op basis van de EU-rijtijdenwet (561/2006).
// - na 4,5 uur rijden 45 min pauze (mag gesplitst: eerst 15, dan 30 min)
// - max. 9 uur rijden per dag (2× per week 10 uur)
// - werkdag (rust tot rust) max. 13 uur (15 uur bij verkorte rust)
// De app weet niet precies wat de tachograaf registreert: hij rekent met de
// tijd sinds de start of de laatste geldige pauze. Wachten bij een klant telt
// dus als "rijden" - de melding komt eerder te vroeg dan te laat. De app
// blokkeert niets; de chauffeur beslist zelf.
import { tijdNaarMinuten } from './tijd.js';

export const GRENZEN = { pauzeBijna: 240, pauzeNu: 270, rijtijd: 540, werkdag: 780 };

export function isRust(activiteit) {
  const a = String(activiteit || '').toLowerCase();
  return a.includes('pauze') || a.includes('rust') || /boot|veer|ferry|trein|tunnel|shuttle/.test(a);
}

// werkdag: { start_tijd }, opdrachten: [{ start_tijd, eind_tijd, status, dagregels: [...], totalen: { nettoMinuten } }]
// nu: "HH:MM". Geeft null als er niet gereden wordt, anders de stand + meldingen.
export function rijtijdStatus(werkdag, opdrachten, nu) {
  const open = (opdrachten || []).find((o) => o.status === 'bezig');
  if (!open) return null;
  const anker = tijdNaarMinuten(werkdag?.start_tijd || (opdrachten[0] || {}).start_tijd);
  const nuM = tijdNaarMinuten(nu);
  if (anker == null || nuM == null) return null;
  // Minuten sinds het begin van de dag; na middernacht loopt het gewoon door.
  const rel = (t) => {
    const m = tijdNaarMinuten(t);
    return m == null ? null : (m - anker + 1440) % 1440;
  };
  const nuRel = rel(nu);

  // Rustmomenten: pauze-stops en tijd tussen twee delen van de dag.
  const rust = [];
  let inPauze = false;
  const gesorteerd = [...opdrachten].filter((o) => o.start_tijd).sort((a, b) => rel(a.start_tijd) - rel(b.start_tijd));
  for (let i = 0; i < gesorteerd.length; i++) {
    const o = gesorteerd[i];
    for (const d of o.dagregels || []) {
      if (!isRust(d.activiteit) || !d.tijd_aankomst) continue;
      if (!d.tijd_vertrek) {
        if (o.status === 'bezig') inPauze = true;
        continue;
      }
      rust.push([rel(d.tijd_aankomst), rel(d.tijd_vertrek)]);
    }
    const volgende = gesorteerd[i + 1];
    if (o.eind_tijd && volgende) rust.push([rel(o.eind_tijd), rel(volgende.start_tijd)]);
  }
  rust.sort((a, b) => a[0] - b[0]);
  let reset = 0;
  let had15 = false;
  for (const [s, e] of rust) {
    if (s == null || e == null || e > nuRel) continue;
    const duur = e - s;
    if (duur >= 45 || (duur >= 30 && had15)) {
      reset = e;
      had15 = false;
    } else if (duur >= 15) had15 = true;
  }
  const zonderPauze = inPauze ? 0 : Math.max(0, nuRel - reset);
  const netto = (opdrachten || []).reduce((t, o) => t + ((o.totalen && o.totalen.nettoMinuten) || 0), 0);
  const werkdagDuur = nuRel;

  const meldingen = [];
  if (!inPauze && zonderPauze >= GRENZEN.pauzeNu)
    meldingen.push({ sleutel: `pauze-nu-${reset}`, niveau: 'fout', titel: 'Tijd voor pauze', tekst: `Je rijdt ${uren(zonderPauze)} zonder pauze. Neem nu 45 minuten pauze.` });
  else if (!inPauze && zonderPauze >= GRENZEN.pauzeBijna)
    meldingen.push({ sleutel: `pauze-bijna-${reset}`, niveau: 'waarschuwing', titel: 'Pauze komt eraan', tekst: `Je rijdt ${uren(zonderPauze)} zonder pauze. Over ${GRENZEN.pauzeNu - zonderPauze} minuten moet je 45 minuten pauze nemen.` });
  if (netto >= GRENZEN.rijtijd)
    meldingen.push({ sleutel: 'rijtijd', niveau: 'fout', titel: 'Maximale rijtijd', tekst: `Je hebt vandaag ${uren(netto)} gewerkt (zonder pauzes). De maximale rijtijd is 9 uur (2× per week 10 uur).` });
  if (werkdagDuur >= GRENZEN.werkdag)
    meldingen.push({ sleutel: 'werkdag', niveau: 'fout', titel: 'Lange werkdag', tekst: `Je bent ${uren(werkdagDuur)} geleden begonnen. Na 13 uur (15 uur bij verkorte rust) moet je dagelijkse rust nemen.` });
  return { zonderPauze, netto, werkdagDuur, inPauze, meldingen };
}

function uren(min) {
  const u = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return `${u}u${String(m).padStart(2, '0')}`;
}
