// Talen voor facturen en factuurmails (vanaf V16): Nederlands, Duits, Engels, Frans.
// De taal staat bij de klant (klanten.taal) en wordt bij het maken van een
// factuur op de factuur gezet (facturen.taal), zodat een verstuurde factuur
// altijd in dezelfde taal opnieuw te maken is.

export const TALEN = [
  ['nl', 'Nederlands'],
  ['de', 'Deutsch'],
  ['en', 'English'],
  ['fr', 'Français'],
];
export const taalCode = (t) => (TALEN.some(([k]) => k === t) ? t : 'nl');

const LOCALE = { nl: 'nl-NL', de: 'de-DE', en: 'en-GB', fr: 'fr-FR' };

const T = {
  nl: {
    factuuradres: 'Factuuradres:',
    ritadres: 'Laad- en losadres:',
    laden: 'Laden',
    lossen: 'Lossen',
    uwBtwNummer: 'Uw btw-nummer',
    hierbij: 'Hierbij brengen wij u in rekening:',
    pos: 'Pos.',
    eenheid: 'Eenheid',
    prijsEenheid: 'Prijs per eenheid',
    subtotaalKolom: 'Subtotaal',
    verlegdRegelEU: (nr) => `Leveringen/diensten binnen de EU, btw verlegd${nr ? ` - Btw-nummer afnemer: ${nr}` : ''}`,
    verlegdRegel: (nr) => `Btw verlegd${nr ? ` - Btw-nummer afnemer: ${nr}` : ''}`,
    betaling: (datum, iban) => `Wij zien uw betaling graag tegemoet vóór ${datum} op rekening ${iban} onder vermelding van het factuurnummer.`,
    maanden: ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'],
    kopKvk: 'KvK',
    kopBtw: 'Btw-nr.',
    factuur: 'FACTUUR',
    creditfactuur: 'CREDITFACTUUR',
    factuurKlein: 'Factuur',
    creditKlein: 'Creditfactuur',
    vervolg: 'vervolg',
    concept: 'CONCEPT',
    conceptVoet: 'CONCEPT – dit is nog geen geldige factuur',
    factuurnummer: 'Factuurnummer',
    creditnummer: 'Creditnummer',
    factuurdatum: 'Factuurdatum',
    vervaldatum: 'Vervaldatum',
    betreftFactuur: 'Betreft factuur',
    uwReferentie: 'Uw referentie',
    onzeReferentie: 'Onze referentie',
    tav: 'T.a.v.',
    crediteuren: 'Crediteurenadministratie',
    btwNr: 'Btw-nr.',
    datum: 'Datum',
    omschrijving: 'Omschrijving',
    aantal: 'Aantal',
    prijs: 'Prijs',
    btw: 'Btw',
    bedrag: 'Bedrag',
    subtotaal: 'Subtotaal excl. btw',
    btwOver: (label, grondslag) => `Btw ${label} over ${grondslag}`,
    btwVerlegd: 'Btw verlegd',
    btwNul: 'Btw 0%',
    btwVrij: 'Vrijgesteld van btw',
    totaal: 'Totaal',
    verlegdLabel: 'verlegd',
    vrijLabel: 'vrijgesteld',
    notaVerlegdEU: 'Btw verlegd naar de afnemer (intracommunautaire dienst, art. 44 en 196 Btw-richtlijn).',
    notaVerlegd: 'Btw verlegd naar de afnemer.',
    notaNul: 'Btw 0%: dienst buiten Nederland / niet in Nederland belast.',
    betalen: (bedrag, datum, iban, naam, nummer) =>
      `Wij verzoeken u het bedrag van ${bedrag} vóór ${datum} over te maken op ${iban} t.n.v. ${naam}, onder vermelding van factuurnummer ${nummer}.`,
    deVervaldatum: 'de vervaldatum',
    opmerkingenKop: 'Opmerkingen',
    creditNota: 'Het bedrag van deze creditfactuur wordt verrekend of aan u terugbetaald.',
    pagina: (a, b) => `Pagina ${a} van ${b}`,
    kvk: 'KvK',
    btwKort: 'Btw',
    rit: 'Rit',
    kilometers: 'kilometers',
    eenheden: { zending: 'zending', uur: 'uur', km: 'km', rit: 'rit', stuk: 'stuk', dag: 'dag', pallet: 'pallet' },
    afdeling: 'Administratie',
    mailOnderwerp: 'Factuur {nummer} – {bedrijf}',
    mailTekst:
      'Geachte heer/mevrouw,\n\nIn de bijlage vindt u factuur {nummer} van {bedrijf} voor een bedrag van {bedrag}, te voldoen vóór {vervaldatum}.\n\nHeeft u vragen over deze factuur? Beantwoord dan gerust deze e-mail.\n\nMet vriendelijke groet,',
    creditOnderwerp: 'Creditfactuur {nummer} – {bedrijf}',
    creditTekst: 'Geachte heer/mevrouw,\n\nIn de bijlage vindt u creditfactuur {nummer} van {bedrijf} voor een bedrag van {bedrag}.\n\nMet vriendelijke groet,',
    creditering: (nr) => `Creditering van factuur ${nr}.`,
  },
  de: {
    factuuradres: 'Rechnungsadresse:',
    ritadres: 'Lade- und Entladeort:',
    laden: 'Beladung',
    lossen: 'Entladung',
    uwBtwNummer: 'Ihre USt-IdNr.',
    hierbij: 'Hiermit stellen wir Ihnen in Rechnung:',
    pos: 'Pos.',
    eenheid: 'Einheit',
    prijsEenheid: 'Einzelpreis',
    subtotaalKolom: 'Summe',
    verlegdRegelEU: (nr) => `Lieferungen/Leistungen innerhalb der EU, Steuerschuldnerschaft des Leistungsempfängers${nr ? ` - USt-IdNr. Kunde: ${nr}` : ''}`,
    verlegdRegel: (nr) => `Steuerschuldnerschaft des Leistungsempfängers${nr ? ` - USt-IdNr. Kunde: ${nr}` : ''}`,
    betaling: (datum, iban) => `Bitte überweisen Sie den Rechnungsbetrag bis zum ${datum} auf das Konto ${iban} unter Angabe der Rechnungsnummer.`,
    maanden: ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'],
    kopKvk: 'HR-Nr. (KvK)',
    kopBtw: 'USt-IdNr.',
    factuur: 'RECHNUNG',
    creditfactuur: 'GUTSCHRIFT',
    factuurKlein: 'Rechnung',
    creditKlein: 'Gutschrift',
    vervolg: 'Fortsetzung',
    concept: 'ENTWURF',
    conceptVoet: 'ENTWURF – dies ist noch keine gültige Rechnung',
    factuurnummer: 'Rechnungsnummer',
    creditnummer: 'Gutschriftsnummer',
    factuurdatum: 'Rechnungsdatum',
    vervaldatum: 'Fällig am',
    betreftFactuur: 'Bezug auf Rechnung',
    uwReferentie: 'Ihre Referenz',
    onzeReferentie: 'Unsere Referenz',
    tav: 'z. Hd.',
    crediteuren: 'Kreditorenbuchhaltung',
    btwNr: 'USt-IdNr.',
    datum: 'Datum',
    omschrijving: 'Beschreibung',
    aantal: 'Menge',
    prijs: 'Preis',
    btw: 'USt',
    bedrag: 'Betrag',
    subtotaal: 'Zwischensumme netto',
    btwOver: (label, grondslag) => `USt ${label} auf ${grondslag}`,
    btwVerlegd: 'Steuerschuldnerschaft des Leistungsempfängers',
    btwNul: 'USt 0%',
    btwVrij: 'Umsatzsteuerfrei',
    totaal: 'Gesamtbetrag',
    verlegdLabel: 'RC',
    vrijLabel: 'frei',
    notaVerlegdEU: 'Steuerschuldnerschaft des Leistungsempfängers (Reverse Charge, Art. 44 und 196 MwSt-Systemrichtlinie).',
    notaVerlegd: 'Steuerschuldnerschaft des Leistungsempfängers (Reverse Charge).',
    notaNul: 'USt 0%: Leistung nicht in den Niederlanden steuerbar.',
    betalen: (bedrag, datum, iban, naam, nummer) =>
      `Bitte überweisen Sie den Betrag von ${bedrag} bis zum ${datum} auf das Konto ${iban} (${naam}) unter Angabe der Rechnungsnummer ${nummer}.`,
    deVervaldatum: 'zum Fälligkeitsdatum',
    opmerkingenKop: 'Bemerkungen',
    creditNota: 'Der Betrag dieser Gutschrift wird verrechnet oder Ihnen erstattet.',
    pagina: (a, b) => `Seite ${a} von ${b}`,
    kvk: 'HR-Nr.',
    btwKort: 'USt-IdNr.',
    rit: 'Transport',
    kilometers: 'Kilometer',
    eenheden: { zending: 'Sendung', uur: 'Std.', km: 'km', rit: 'Fahrt', stuk: 'Stk.', dag: 'Tag', pallet: 'Palette' },
    afdeling: 'Buchhaltung',
    mailOnderwerp: 'Rechnung {nummer} – {bedrijf}',
    mailTekst:
      'Sehr geehrte Damen und Herren,\n\nanbei erhalten Sie die Rechnung {nummer} von {bedrijf} über {bedrag}, zahlbar bis zum {vervaldatum}.\n\nBei Fragen zu dieser Rechnung antworten Sie gerne auf diese E-Mail.\n\nMit freundlichen Grüßen',
    creditOnderwerp: 'Gutschrift {nummer} – {bedrijf}',
    creditTekst: 'Sehr geehrte Damen und Herren,\n\nanbei erhalten Sie die Gutschrift {nummer} von {bedrijf} über {bedrag}.\n\nMit freundlichen Grüßen',
    creditering: (nr) => `Gutschrift zu Rechnung ${nr}.`,
  },
  en: {
    factuuradres: 'Invoice address:',
    ritadres: 'Loading and delivery address:',
    laden: 'Loading',
    lossen: 'Delivery',
    uwBtwNummer: 'Your VAT number',
    hierbij: 'Hereby we charge you:',
    pos: 'Pos.',
    eenheid: 'Unit',
    prijsEenheid: 'Unit price',
    subtotaalKolom: 'Sub-total',
    verlegdRegelEU: (nr) => `Deliveries/services within the EU, VAT reverse-charged${nr ? ` - Customer VAT number: ${nr}` : ''}`,
    verlegdRegel: (nr) => `VAT reverse-charged${nr ? ` - Customer VAT number: ${nr}` : ''}`,
    betaling: (datum, iban) => `We look forward to receiving your payment before ${datum} to Bank Account ${iban} quoting the invoice number.`,
    maanden: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
    kopKvk: 'CoC',
    kopBtw: 'VAT no.',
    factuur: 'INVOICE',
    creditfactuur: 'CREDIT NOTE',
    factuurKlein: 'Invoice',
    creditKlein: 'Credit note',
    vervolg: 'continued',
    concept: 'DRAFT',
    conceptVoet: 'DRAFT – this is not yet a valid invoice',
    factuurnummer: 'Invoice number',
    creditnummer: 'Credit note number',
    factuurdatum: 'Invoice date',
    vervaldatum: 'Due date',
    betreftFactuur: 'Relates to invoice',
    uwReferentie: 'Your reference',
    onzeReferentie: 'Our reference',
    tav: 'Attn.',
    crediteuren: 'Accounts Payable',
    btwNr: 'VAT no.',
    datum: 'Date',
    omschrijving: 'Description',
    aantal: 'Qty',
    prijs: 'Price',
    btw: 'VAT',
    bedrag: 'Amount',
    subtotaal: 'Subtotal excl. VAT',
    btwOver: (label, grondslag) => `VAT ${label} on ${grondslag}`,
    btwVerlegd: 'VAT reverse charged',
    btwNul: 'VAT 0%',
    btwVrij: 'VAT exempt',
    totaal: 'Total',
    verlegdLabel: 'RC',
    vrijLabel: 'exempt',
    notaVerlegdEU: 'VAT reverse charged to the customer (intra-Community service, Art. 44 and 196 VAT Directive).',
    notaVerlegd: 'VAT reverse charged to the customer.',
    notaNul: 'VAT 0%: service not taxable in the Netherlands.',
    betalen: (bedrag, datum, iban, naam, nummer) =>
      `Please transfer the amount of ${bedrag} before ${datum} to ${iban} in the name of ${naam}, quoting invoice number ${nummer}.`,
    deVervaldatum: 'the due date',
    opmerkingenKop: 'Remarks',
    creditNota: 'The amount of this credit note will be offset or refunded to you.',
    pagina: (a, b) => `Page ${a} of ${b}`,
    kvk: 'CoC',
    btwKort: 'VAT',
    rit: 'Transport',
    kilometers: 'kilometres',
    eenheden: { zending: 'shipm.', uur: 'hrs', km: 'km', rit: 'trip', stuk: 'pcs', dag: 'day', pallet: 'pallet' },
    afdeling: 'Accounts',
    mailOnderwerp: 'Invoice {nummer} – {bedrijf}',
    mailTekst:
      'Dear Sir or Madam,\n\nPlease find attached invoice {nummer} from {bedrijf} for the amount of {bedrag}, payable before {vervaldatum}.\n\nIf you have any questions about this invoice, simply reply to this e-mail.\n\nKind regards,',
    creditOnderwerp: 'Credit note {nummer} – {bedrijf}',
    creditTekst: 'Dear Sir or Madam,\n\nPlease find attached credit note {nummer} from {bedrijf} for the amount of {bedrag}.\n\nKind regards,',
    creditering: (nr) => `Credit for invoice ${nr}.`,
  },
  fr: {
    factuuradres: 'Adresse de facturation :',
    ritadres: 'Lieu de chargement et de livraison :',
    laden: 'Chargement',
    lossen: 'Livraison',
    uwBtwNummer: 'Votre n° TVA',
    hierbij: 'Nous vous facturons ce qui suit :',
    pos: 'Pos.',
    eenheid: 'Unité',
    prijsEenheid: 'Prix unitaire',
    subtotaalKolom: 'Sous-total',
    verlegdRegelEU: (nr) => `Livraisons/prestations intracommunautaires, autoliquidation de la TVA${nr ? ` - N° TVA client : ${nr}` : ''}`,
    verlegdRegel: (nr) => `Autoliquidation de la TVA${nr ? ` - N° TVA client : ${nr}` : ''}`,
    betaling: (datum, iban) => `Nous vous remercions de bien vouloir effectuer le paiement avant le ${datum} sur le compte ${iban} en mentionnant le numéro de facture.`,
    maanden: ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'],
    kopKvk: 'CdC (KvK)',
    kopBtw: 'N° TVA',
    factuur: 'FACTURE',
    creditfactuur: 'AVOIR',
    factuurKlein: 'Facture',
    creditKlein: 'Avoir',
    vervolg: 'suite',
    concept: 'BROUILLON',
    conceptVoet: "BROUILLON – ceci n'est pas encore une facture valable",
    factuurnummer: 'Numéro de facture',
    creditnummer: "Numéro d'avoir",
    factuurdatum: 'Date de facture',
    vervaldatum: "Date d'échéance",
    betreftFactuur: 'Concerne la facture',
    uwReferentie: 'Votre référence',
    onzeReferentie: 'Notre référence',
    tav: "À l'att. de",
    crediteuren: 'Service comptabilité fournisseurs',
    btwNr: 'N° TVA',
    datum: 'Date',
    omschrijving: 'Description',
    aantal: 'Qté',
    prijs: 'Prix',
    btw: 'TVA',
    bedrag: 'Montant',
    subtotaal: 'Sous-total HT',
    btwOver: (label, grondslag) => `TVA ${label} sur ${grondslag}`,
    btwVerlegd: 'Autoliquidation de la TVA',
    btwNul: 'TVA 0%',
    btwVrij: 'Exonéré de TVA',
    totaal: 'Total',
    verlegdLabel: 'autoliq.',
    vrijLabel: 'exonéré',
    notaVerlegdEU: 'Autoliquidation : TVA due par le preneur (prestation intracommunautaire, art. 44 et 196 de la directive TVA).',
    notaVerlegd: 'Autoliquidation : TVA due par le preneur.',
    notaNul: 'TVA 0% : prestation non imposable aux Pays-Bas.',
    betalen: (bedrag, datum, iban, naam, nummer) =>
      `Nous vous prions de virer le montant de ${bedrag} avant le ${datum} sur le compte ${iban} au nom de ${naam}, en mentionnant le numéro de facture ${nummer}.`,
    deVervaldatum: "la date d'échéance",
    opmerkingenKop: 'Remarques',
    creditNota: 'Le montant de cet avoir sera compensé ou vous sera remboursé.',
    pagina: (a, b) => `Page ${a} sur ${b}`,
    kvk: 'CdC',
    btwKort: 'TVA',
    rit: 'Transport',
    kilometers: 'kilomètres',
    eenheden: { zending: 'envoi', uur: 'h', km: 'km', rit: 'trajet', stuk: 'pce', dag: 'jour', pallet: 'palette' },
    afdeling: 'Comptabilité',
    mailOnderwerp: 'Facture {nummer} – {bedrijf}',
    mailTekst:
      "Madame, Monsieur,\n\nVeuillez trouver ci-joint la facture {nummer} de {bedrijf} d'un montant de {bedrag}, payable avant le {vervaldatum}.\n\nPour toute question concernant cette facture, il vous suffit de répondre à cet e-mail.\n\nCordialement,",
    creditOnderwerp: 'Avoir {nummer} – {bedrijf}',
    creditTekst: "Madame, Monsieur,\n\nVeuillez trouver ci-joint l'avoir {nummer} de {bedrijf} d'un montant de {bedrag}.\n\nCordialement,",
    creditering: (nr) => `Avoir relatif à la facture ${nr}.`,
  },
};

export function tekst(taal) {
  return T[taalCode(taal)];
}

/** € 1.850,00 (nl/de) · €1,850.00 (en) · 1 850,00 € (fr). Alleen tekens die in de PDF passen. */
export function euroT(n, taal = 'nl') {
  const t = taalCode(taal);
  const v = Number(n) || 0;
  const s = v.toLocaleString(LOCALE[t], { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/[  ]/g, ' ');
  if (t === 'fr') return `${s} €`;
  if (t === 'en') return `€${s}`;
  if (t === 'de') return `${s} €`;
  return `€ ${s}`;
}
export function getalT(n, taal = 'nl') {
  return (Number(n) || 0).toLocaleString(LOCALE[taalCode(taal)], { minimumFractionDigits: 0, maximumFractionDigits: 2 }).replace(/[  ]/g, ' ');
}
/** Bedrag zonder valutateken (prijskolom). */
export function bedragT(n, taal = 'nl') {
  return (Number(n) || 0).toLocaleString(LOCALE[taalCode(taal)], { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/[  ]/g, ' ');
}
/** 02-12-2026 (nl) · 02.12.2026 (de) · 02/12/2026 (en, fr). */
export function datumT(iso, taal = 'nl') {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const sep = { nl: '-', de: '.', en: '/', fr: '/' }[taalCode(taal)];
  return [m[3], m[2], m[1]].join(sep);
}
export function eenheidT(eenheid, taal = 'nl') {
  const e = String(eenheid || '');
  return tekst(taal).eenheden[e] || e;
}

/** 9 juli 2026 · 9. Juli 2026 · 9 July 2026 · 9 juillet 2026 */
export function langeDatumT(iso, taal = 'nl') {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const t = taalCode(taal);
  const dag = String(Number(m[3]));
  return `${t === 'de' ? `${dag}.` : dag} ${tekst(t).maanden[Number(m[2]) - 1]} ${m[1]}`;
}
/** Landnaam in de taal van de factuur (BE → België / Belgien / Belgium / Belgique). */
export function landT(code, taal = 'nl') {
  const c = String(code || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return c;
  try {
    return new Intl.DisplayNames([LOCALE[taalCode(taal)]], { type: 'region' }).of(c) || c;
  } catch {
    return c;
  }
}
