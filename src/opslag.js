// Opslag van geüploade bestanden (CMR, pakbonnen, foto's, handtekeningen) op
// dezelfde persistente schijf als de database, zodat ze een redeploy
// overleven (net als data/transport.db).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './db.js';

export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const BACKUPS_DIR = path.join(DATA_DIR, 'backups');

function veiligeBestandsnaam(naam) {
  const schoon = (naam || 'bestand').replace(/[^a-zA-Z0-9.\-_]/g, '_');
  return schoon.slice(-80) || 'bestand';
}

// Herkent het bestandstype aan de inhoud (niet aan de naam): alleen foto's en
// PDF zijn toegestaan. Geeft de juiste extensie terug, of null.
export function bestandTypeUitInhoud(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const b = buffer;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return '.png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';
  if (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a') return '.gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return '.pdf';
  if (b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(b.subarray(8, 12).toString('latin1'))) return '.heic';
  return null;
}

export const UPLOAD_FOUT = 'Alleen foto\'s (JPG, PNG, WEBP, HEIC) of PDF-bestanden zijn toegestaan.';
export const DOCUMENT_FOUT = 'Alleen foto\'s, PDF, Excel (xlsx/csv), Word (docx) of e-mail (eml) zijn toegestaan.';

// Voor ritdocumenten (V32): naast foto's en PDF ook Excel, CSV, Word en e-mail,
// zodat ze in de viewers geopend kunnen worden. Ook hier telt de inhoud:
// een .docx moet echt een Word-zip zijn, een .eml echt een e-mail (tekst).
export function documentTypeUitInhoud(buffer, naam = '') {
  const basis = bestandTypeUitInhoud(buffer);
  if (basis) return basis;
  if (!buffer || buffer.length < 4) return null;
  const ext = (String(naam).match(/\.([a-z0-9]{1,5})$/i) || [, ''])[1].toLowerCase();
  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
  if (isZip) {
    const kop = buffer.subarray(0, 1024 * 1024).toString('latin1') + buffer.subarray(Math.max(0, buffer.length - 256 * 1024)).toString('latin1');
    if (kop.includes('word/')) return ['docm', 'dotx', 'dotm'].includes(ext) ? `.${ext}` : '.docx';
    if (kop.includes('xl/')) return ['xlsm', 'xltx', 'xltm'].includes(ext) ? `.${ext}` : '.xlsx';
    return null;
  }
  const begin = buffer.subarray(0, Math.min(buffer.length, 64 * 1024));
  if (begin.includes(0)) return null; // binair: geen tekstbestand
  const tekst = begin.toString('latin1');
  if (ext === 'csv') return '.csv';
  // Een e-mail begint met kopregels ("Naam: waarde"), met minstens From of Subject.
  if (ext === 'eml' && /^[\w-]+:[^\n]*\r?\n/.test(tekst) && /^(From|Subject|Date):/im.test(tekst)) return '.eml';
  return null;
}

export function slaBestandOp(buffer, origineleNaam, submap = '', { document = false } = {}) {
  const ext = document ? documentTypeUitInhoud(buffer, origineleNaam) : bestandTypeUitInhoud(buffer);
  if (!ext) throw new Error(document ? DOCUMENT_FOUT : UPLOAD_FOUT);
  const map = path.join(UPLOADS_DIR, submap);
  fs.mkdirSync(map, { recursive: true });
  const basis = veiligeBestandsnaam(origineleNaam).replace(/\.[a-zA-Z0-9]{1,6}$/, '').slice(0, 60) || 'bestand';
  const naam = `${randomUUID()}-${basis}${ext}`;
  fs.writeFileSync(path.join(map, naam), buffer);
  return submap ? `${submap}/${naam}` : naam;
}

export function bestandPad(relatiefPad) {
  const volledig = path.normalize(path.join(UPLOADS_DIR, String(relatiefPad)));
  if (!volledig.startsWith(UPLOADS_DIR + path.sep)) {
    throw new Error('Ongeldig bestandspad.');
  }
  return volledig;
}

export function bestandBestaat(relatiefPad) {
  try {
    return fs.statSync(bestandPad(relatiefPad)).isFile();
  } catch {
    return false;
  }
}

export function verwijderBestand(relatiefPad) {
  try {
    fs.unlinkSync(bestandPad(relatiefPad));
  } catch {
    // Bestand bestond al niet (meer) — geen probleem.
  }
}
