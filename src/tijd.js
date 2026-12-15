// Tijdzone-hulpfuncties. De server draait (in Docker) mogelijk op UTC, maar alle
// datums/tijden in de app moeten kloppen met de Nederlandse wandklok — dus
// consequent omrekenen naar Europe/Amsterdam, met automatische zomer-/
// wintertijd (nooit een vast urenverschil hardcoden, dat loopt anders elk
// najaar/voorjaar weer een uur fout).

const ZONE = 'Europe/Amsterdam';

// Geeft "HH:MM" in Nederlandse tijd, voor een gegeven moment (standaard nu).
export function huidigeTijd(moment = new Date()) {
  return new Intl.DateTimeFormat('nl-NL', {
    timeZone: ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(moment);
}

// Geeft "YYYY-MM-DD" in Nederlandse tijd, voor een gegeven moment (standaard nu).
export function huidigeDatum(moment = new Date()) {
  // en-CA geeft altijd YYYY-MM-DD formaat.
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(moment);
}

// Dag van de week in Nederlandse tijd: 1 = maandag ... 7 = zondag.
export function huidigeDagVanWeek(moment = new Date()) {
  const label = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, weekday: 'short' }).format(moment);
  const volgorde = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return volgorde[label] || 1;
}

// Rekent "HH:MM" om naar minuten sinds middernacht.
export function tijdNaarMinuten(hhmm) {
  if (!hhmm || typeof hhmm !== 'string' || !hhmm.includes(':')) return null;
  const [u, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(u) || Number.isNaN(m)) return null;
  return u * 60 + m;
}

// Verschil in minuten tussen twee "HH:MM"-tijden op dezelfde (of opeenvolgende) dag.
// Als eind < start wordt aangenomen dat het over middernacht heen gaat.
export function minutenTussen(vanTijd, totTijd) {
  const van = tijdNaarMinuten(vanTijd);
  const tot = tijdNaarMinuten(totTijd);
  if (van === null || tot === null) return 0;
  let verschil = tot - van;
  if (verschil < 0) verschil += 24 * 60;
  return verschil;
}

// Telt `n` dagen op bij een "YYYY-MM-DD"-datum (n mag negatief zijn). Puur
// kalenderrekenwerk op de datumonderdelen zelf (via Date.UTC), dus geen
// tijdzone-onzekerheid — dit is geen wandklok-moment, alleen een kalenderdag.
export function addDagen(datumIso, n) {
  const [j, m, d] = datumIso.split('-').map(Number);
  const basis = new Date(Date.UTC(j, m - 1, d));
  basis.setUTCDate(basis.getUTCDate() + n);
  return basis.toISOString().slice(0, 10);
}

// Dag-van-de-week (1 = maandag ... 7 = zondag) voor een "YYYY-MM-DD"-datum.
export function dagVanWeekVoorDatum(datumIso) {
  const [j, m, d] = datumIso.split('-').map(Number);
  const basis = new Date(Date.UTC(j, m - 1, d));
  const dag = basis.getUTCDay(); // 0 = zondag
  return dag === 0 ? 7 : dag;
}

// Maandag t/m zondag van de week waar `datumIso` in valt.
export function weekBereikVanDatum(datumIso) {
  const dagNummer = dagVanWeekVoorDatum(datumIso);
  const maandag = addDagen(datumIso, -(dagNummer - 1));
  const zondag = addDagen(maandag, 6);
  return { van: maandag, tot: zondag };
}

// Eerste en laatste dag van de maand `offset` maanden t.o.v. de maand van
// `datumIso` (offset 0 = dezelfde maand, -1 = vorige maand, enz.).
export function maandBereikVanDatum(datumIso, offset = 0) {
  const [j, m] = datumIso.split('-').map(Number);
  const eersteDag = new Date(Date.UTC(j, m - 1 + offset, 1));
  const laatsteDag = new Date(Date.UTC(j, m + offset, 0));
  return { van: eersteDag.toISOString().slice(0, 10), tot: laatsteDag.toISOString().slice(0, 10) };
}

export default {
  huidigeTijd,
  huidigeDatum,
  huidigeDagVanWeek,
  tijdNaarMinuten,
  minutenTussen,
  addDagen,
  dagVanWeekVoorDatum,
  weekBereikVanDatum,
  maandBereikVanDatum,
};

// Tijdverschil t.o.v. Nederland (V73). Tijden worden opgeslagen zoals de
// chauffeur ze op de klok ziet (lokaal) met het verschil erbij; rekenen gebeurt
// in Nederlandse tijd: NL = lokaal − verschil (Engeland 15:00, −60 → NL 16:00).
export const TIJDVERSCHILLEN = [
  [0, 'NL-tijd'],
  [-60, '−1 uur (Engeland, Ierland, Portugal)'],
  [60, '+1 uur (Finland, Baltische staten, Roemenië, Bulgarije, Griekenland)'],
  [-120, '−2 uur'],
  [120, '+2 uur (Turkije, Oekraïne-oost)'],
];
export function geldigTijdverschil(w) {
  const n = Number(w);
  return Number.isInteger(n) && n % 30 === 0 && n >= -180 && n <= 180 ? n : 0;
}
export function tvKort(tv) {
  const n = Number(tv) || 0;
  if (!n) return '';
  const u = n / 60;
  return `${u > 0 ? '+' : '−'}${Math.abs(u)}u`;
}
// Lokale klok voor een tijdverschil: "HH:MM" en "YYYY-MM-DD".
export function lokaleTijd(tv = 0, moment = new Date()) {
  return huidigeTijd(new Date(moment.getTime() + (Number(tv) || 0) * 60000));
}
export function lokaleDatum(tv = 0, moment = new Date()) {
  return huidigeDatum(new Date(moment.getTime() + (Number(tv) || 0) * 60000));
}
const mod = (a, n) => ((a % n) + n) % n;

// Tijdlijn van een opdracht over meerdere dagen (V45). Elke stop en het einde
// hebben een dag (0 = werkdag, 1 = dag erna …). Is die niet opgeslagen, dan
// volgt hij uit de volgorde: een tijd die "terug" gaat is de volgende dag.
// Geeft per stop { dag, aankomst, vertrek } in minuten vanaf 00:00 van de werkdag
// (in Nederlandse tijd, V73), en het einde.
export function opdrachtTijdlijn(opdracht, dagregels) {
  const t = (x) => tijdNaarMinuten(x);
  const tvStart = Number(opdracht && opdracht.start_tv) || 0;
  const s0 = t(opdracht && opdracht.start_tijd);
  const start = s0 == null ? null : s0 - tvStart;
  let vorige = start;
  const naVolgorde = (m) => (vorige == null ? m : vorige + mod(m - vorige, 1440));
  const stops = (dagregels || []).map((d) => {
    const tv = Number(d.tv) || 0;
    const a = t(d.tijd_aankomst);
    const v = t(d.tijd_vertrek);
    let aankomst = null;
    if (a != null) aankomst = d.dag != null ? d.dag * 1440 + a - tv : naVolgorde(a - tv);
    if (aankomst != null) vorige = aankomst;
    let vertrek = null;
    if (v != null) {
      if (d.dag_vertrek != null) vertrek = d.dag_vertrek * 1440 + v - tv;
      else vertrek = aankomst != null ? aankomst + mod(v - a, 1440) : naVolgorde(v - tv);
    }
    if (vertrek != null) vorige = vertrek;
    const anker = aankomst ?? vertrek;
    // De getoonde dag is de lokale kalenderdag.
    return { dag: anker != null ? Math.floor((anker + tv) / 1440) : d.dag ?? null, dagVertrek: vertrek != null ? Math.floor((vertrek + tv) / 1440) : null, aankomst, vertrek, tv };
  });
  const tvEind = Number(opdracht && opdracht.eind_tv) || 0;
  const e = t(opdracht && opdracht.eind_tijd);
  let eind = null;
  if (e != null) eind = opdracht.eind_dag != null ? opdracht.eind_dag * 1440 + e - tvEind : naVolgorde(e - tvEind);
  return { start, stops, eind, eindDag: eind != null ? Math.floor((eind + tvEind) / 1440) : null };
}

// Overlap tussen delen van één dag (V73): bijv. een rit die de klant tot thuis
// betaalt terwijl onderweg al een nieuwe rit is gestart. Geeft het aantal
// minuten dat dubbel zou tellen als je de delen optelt.
export function dubbeleMinuten(intervallen) {
  const lijst = intervallen.filter((x) => x && x[0] != null && x[1] != null && x[1] > x[0]).sort((a, b) => a[0] - b[0]);
  let som = 0;
  let unie = 0;
  let van = null;
  let tot = null;
  for (const [a, b] of lijst) {
    som += b - a;
    if (van == null || a > tot) {
      if (van != null) unie += tot - van;
      van = a;
      tot = b;
    } else if (b > tot) tot = b;
  }
  if (van != null) unie += tot - van;
  return Math.max(0, som - unie);
}
