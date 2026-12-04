// Eenvoudige, veilige zip-lezer voor .xlsx en .docx (die zijn een zip met XML).
// Alleen lezen, alleen 'stored' en 'deflate', met limieten tegen zip-bommen.
import zlib from 'node:zlib';

export const MAX_ZIP_BESTAND = 20 * 1024 * 1024; // 20 MB per bestand
export const MAX_UITGEPAKT = 250 * 1024 * 1024; // 250 MB uitgepakt in totaal

export function isZip(buf) {
  return !!buf && buf.length > 22 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

// Geeft { namen, heeft(naam), lees(naam) → Buffer|null, leesTekst(naam) → string|null }.
export function openZip(buf) {
  if (!isZip(buf)) throw new Error('Geen geldig Office-bestand (geen zip).');
  if (buf.length > MAX_ZIP_BESTAND) throw new Error('Bestand is te groot om te tonen (max. 20 MB).');
  // End of central directory zoeken (achteraan, max. 64 KB commentaar).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Beschadigd bestand (zip-index ontbreekt).');
  const aantal = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const items = new Map();
  let totaal = 0;
  for (let n = 0; n < aantal; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Beschadigd bestand (zip-index).');
    const methode = buf.readUInt16LE(p + 10);
    const gecomprimeerd = buf.readUInt32LE(p + 20);
    const grootte = buf.readUInt32LE(p + 24);
    const naamLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const comLen = buf.readUInt16LE(p + 32);
    const lokaal = buf.readUInt32LE(p + 42);
    const naam = buf.subarray(p + 46, p + 46 + naamLen).toString('utf8').replace(/\\/g, '/');
    totaal += grootte;
    if (totaal > MAX_UITGEPAKT) throw new Error('Bestand pakt te groot uit (max. 250 MB).');
    items.set(naam.replace(/^\//, ''), { methode, gecomprimeerd, grootte, lokaal });
    p += 46 + naamLen + extraLen + comLen;
  }
  const cache = new Map();
  function lees(naam) {
    const sleutel = String(naam || '').replace(/^\//, '');
    if (cache.has(sleutel)) return cache.get(sleutel);
    let it = items.get(sleutel);
    if (!it) {
      // Office gebruikt soms andere hoofdletters in relaties.
      const lc = sleutel.toLowerCase();
      for (const [k, v] of items) if (k.toLowerCase() === lc) it = v;
    }
    if (!it) return null;
    const l = it.lokaal;
    if (l + 30 > buf.length || buf.readUInt32LE(l) !== 0x04034b50) return null;
    const start = l + 30 + buf.readUInt16LE(l + 26) + buf.readUInt16LE(l + 28);
    const ruw = buf.subarray(start, start + it.gecomprimeerd);
    let data = null;
    if (it.methode === 0) data = Buffer.from(ruw);
    else if (it.methode === 8) {
      try {
        data = zlib.inflateRawSync(ruw, { maxOutputLength: Math.min(MAX_UITGEPAKT, Math.max(it.grootte, 1) + 1024) });
      } catch {
        return null;
      }
    }
    cache.set(sleutel, data);
    return data;
  }
  return {
    namen: [...items.keys()],
    heeft: (naam) => items.has(String(naam).replace(/^\//, '')),
    lees,
    leesTekst: (naam) => {
      const b = lees(naam);
      return b ? b.toString('utf8').replace(/^﻿/, '') : null;
    },
  };
}

// Pad binnen de zip oplossen ten opzichte van een map (voor relaties).
export function zipPad(basisMap, doel) {
  if (!doel) return '';
  if (doel.startsWith('/')) return doel.slice(1);
  const delen = (basisMap ? basisMap.split('/') : []).filter(Boolean);
  for (const d of doel.split('/')) {
    if (d === '..') delen.pop();
    else if (d && d !== '.') delen.push(d);
  }
  return delen.join('/');
}
