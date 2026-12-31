# Transport Manager — De Vreugd Transport

Versie 125 (125.0.0) · Node.js 22 · SQLite (`node:sqlite`) · Docker / Portainer

Huisstijl, inloggen en beheer zijn gelijk aan **WorkPortal** (De Vreugd
Productietechniek), met "Transport" in het logo en zonder payoff.

Compleet planning-, uitvoerings- en beheersysteem voor een transportbedrijf:
de planner plant ritten en routes, houdt klanten/tarieven/voertuigen bij en
ziet in één dashboard hoe het bedrijf ervoor staat; chauffeurs zien op hun
telefoon hun eigen dag, werken taken bij (onderweg/afgerond), uploaden
documenten (CMR, pakbon, foto's — desnoods rechtstreeks met de camera) en
zetten een digitale handtekening.

Gebouwd met zo min mogelijk externe packages — puur met de ingebouwde tools
van Node.js (`node:sqlite`, `node:http`, `node:crypto`). Er is precies één
bewuste uitzondering: het pakket `web-push`, nodig voor echte pushmeldingen
naar de telefoon van chauffeurs. In Docker wordt dat automatisch
geïnstalleerd tijdens het bouwen van de image.

## Mappen

```
TransportManager-App\
├── 1 Info\
├── 2 Oude versie's\
├── TransportManager\              <- hostmap = git-kopie van GitHub (niet zelf in werken)
├── transportmanager-app-V125.zip
└── transportmanager-app-V125\       <- uitgepakte zip (bestanden staan direct in de root)
    ├── publiceren.cmd             <- naar GitHub publiceren
    ├── Dockerfile
    ├── docker-compose.yml         <- stack voor Portainer
    ├── docker-entrypoint.sh
    ├── .env.example               <- overzicht omgevingsvariabelen
    ├── package.json
    ├── src\                       <- server (Node.js)
    ├── public\                    <- css, js, logo, iconen, service worker
    └── scripts\
```

GitHub: https://github.com/CeesdeVreugd/transportmanager-app

Alle gegevens (database `transport.db`, geüploade CMR's/pakbonnen/foto's/
handtekeningen in `uploads/`, back-ups in `backups/` en de OneDrive-koppeling)
staan in het Docker-volume `transportmanager-data` (in de container: `/data`).
Updaten via "Pull and redeploy" laat die gegevens staan. Databasewijzigingen
worden bij het opstarten automatisch en zonder dataverlies doorgevoerd.

## Installeren in Portainer (eerste keer)

1. Pak de zip uit in `TransportManager-App` (bijv.
   `TransportManager-App\transportmanager-app-V1`) en dubbelklik op
   **`publiceren.cmd`**. De eerste keer haalt het script de (lege)
   GitHub-repository op in de hostmap `TransportManager`, zet de bestanden
   erin en pusht naar GitHub.
2. Portainer → Stacks → Add stack → **Repository**:
   - Name: `transportmanager-app`
   - Repository URL: `https://github.com/CeesdeVreugd/transportmanager-app`
     (bij een privé-repo: Authentication aan, met GitHub-gebruikersnaam en
     een personal access token — zelfde als bij de andere stacks)
   - Repository reference: `refs/heads/main`
   - Compose path: `docker-compose.yml`
3. Environment variables invullen in de Portainer-UI. **Neem de waarden over
   uit de oude omgeving** (Railway → Variables) en voor mail dezelfde
   app-registratie als WorkPortal:

| Variabele | Uitleg |
|---|---|
| `APP_URL` | **Verplicht.** `https://transportmanager.devreugd-pt.nl`. Bepaalt ook of cookies Secure zijn |
| `ADMIN_EMAIL` / `ADMIN_NAME` | **Verplicht.** Eerste beheerder (Directie + Beheerder), wordt bij de start aangemaakt als dit account nog niet bestaat |
| `SECRET_KEY` | Lange willekeurige tekst (min. 40 tekens). Leeg = de app maakt er zelf een in `/data/secret_key`. Niet meer wijzigen: anders is iedereen uitgelogd |
| `GRAPH_TENANT_ID` / `GRAPH_CLIENT_ID` / `GRAPH_CLIENT_SECRET` | App-registratie Microsoft 365 (Mail.Send) — dezelfde als WorkPortal mag |
| `MAIL_FROM` | Mailbox waaruit verstuurd wordt (inlogcodes, welkomstmail, klant-e-mails) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Pushmeldingen. Gebruik **dezelfde** sleutels als in de oude omgeving |
| `VAPID_CONTACT_EMAIL` | Contactadres voor pushmeldingen, bijv. `info@devreugd-dt.nl` |
| `ORS_API_KEY` | OpenRouteService: automatische afstand, kaart, volgorde-optimalisatie |
| `RESEND_API_KEY` / `RESEND_AFZENDER` | Alternatief voor mail, alleen als `GRAPH_*` leeg is |
| `ONEDRIVE_CLIENT_ID` / `ONEDRIVE_TENANT_ID` | Back-ups ook naar OneDrive (tenant standaard `common`) |
| `TM_MEM_LIMIT` | Geheugengrens container, standaard `1g` |

4. Klik op **Deploy the stack**. Controle: in Portainer → Containers staat
   `transportmanager-app` op *healthy*; `https://<adres>/health` geeft
   `{"status":"ok"}`.
5. Nginx Proxy Manager → Proxy Host toevoegen:
   - Domain: `transportmanager.devreugd-pt.nl` (DNS moet naar het publieke IP wijzen)
   - Forward Hostname: `transportmanager-app`, Forward Port: `3000`, scheme `http`
   - **Websockets Support** mag uit; **Block Common Exploits** aan
   - SSL: Let's Encrypt, **Force SSL**, HTTP/2 aan (HTTPS is verplicht voor
     pushmeldingen, camera en "Zet op beginscherm")
   - Tabblad Advanced (voor grote foto-uploads en het terugzetten van de database):
     `client_max_body_size 500m;`
6. Inloggen met `ADMIN_EMAIL` → code uit de mail → pincode instellen.
   Zonder mailinstellingen werkt de app in **testmodus**: de inlogcode staat
   dan in het containerlog (Portainer → Containers → `transportmanager-app` → Logs).

## Overzetten vanaf de oude omgeving (Railway)

Eenmalig, nadat de nieuwe omgeving draait. Doe dit op een rustig moment
(liefst als de chauffeurs niets invoeren), en laat de oude omgeving nog even
bestaan tot alles gecontroleerd is.

1. **Oude omgeving** → Back-ups → **Nu back-uppen** → download de nieuwste
   back-up (`transport-backup-....db`).
2. **Nieuwe omgeving** → log in met `ADMIN_EMAIL` (e-mailcode + pincode) →
   Back-ups → onderaan **Overzetten vanaf de oude omgeving** → Stap 1:
   kies het `.db`-bestand → **Database terugzetten**. De app herstart zichzelf
   (± 10 seconden) en gebruikt dan de oude database. De vorige (lege)
   database blijft bewaard als `backups/voor-herstel-....db`.
3. Log opnieuw in (e-mailcode + pincode). Alle gebruikers uit de oude
   omgeving zijn automatisch omgezet: planners → functierol **Planning** +
   **Beheerder** (dezelfde toegang als voorheen), chauffeurs → functierol
   **Chauffeur**. Iedereen logt voortaan in met zijn eigen e-mailadres;
   wachtwoorden en de oude chauffeurscodes vervallen.
4. Back-ups → Overzetten → Stap 2: vul het adres van de oude omgeving
   (bijv. `https://....up.railway.app`) en je **oude** planner-e-mail/wachtwoord in →
   **Bestanden ophalen**. De app haalt alle CMR's, pakbonnen, foto's en
   handtekeningen op die in de database staan. Ververs de pagina voor de
   voortgang; "Nu ontbreken er 0 bestand(en)" = compleet. Je kunt dit
   veilig vaker doen (al aanwezige bestanden worden overgeslagen).
5. Back-ups in de lijst die uit de oude omgeving komen zijn hier niet als
   bestand aanwezig; klik op **Nu back-uppen** voor een eerste nieuwe back-up.
6. OneDrive (indien gebruikt): opnieuw **Koppel OneDrive** in Back-ups.
7. **Chauffeurs**: het adres verandert, dus op de telefoon het oude icoon
   verwijderen, het nieuwe adres openen, opnieuw "Zet op beginscherm" en
   meldingen opnieuw toestaan.
8. Alles gecontroleerd? Dan kan de oude omgeving (Railway) uit.

## Publiceren / updaten

1. Pak de nieuwe zip uit in `TransportManager-App` (bijv.
   `TransportManager-App\transportmanager-app-V2`).
2. Dubbelklik op **`publiceren.cmd`** in die map. Het script:
   - haalt de eerste keer de repository
     `https://github.com/CeesdeVreugd/transportmanager-app.git` op in de
     hostmap `TransportManager-App\TransportManager`;
   - kopieert de nieuwe bestanden naar de hostmap (oude bestanden worden opgeruimd);
   - commit en pusht naar GitHub.
3. Portainer → stack `transportmanager-app` → **Pull and redeploy** (met
   "Re-pull image and redeploy"). Gegevens blijven staan.

## Lokaal draaien (ontwikkelen, zonder Docker)

```
npm install
node src/server.js
```

De app draait dan op http://localhost:3000 (of de poort uit `PORT`). De
data komt in de map `data/` (of in `DATA_DIR` als die is ingesteld). Node.js
22.5 of nieuwer is nodig.

## Huisstijl (gelijk aan WorkPortal)

Donkerblauw `#0A0A96` als basis, felblauw `#0080FF` als accent, lettertype
Ubuntu. Alle kleuren staan als variabelen bovenaan `public/styles.css` (dat
is de stylesheet van WorkPortal, met onderaan een laag die de bestaande
Transport-schermen dezelfde knoppen, kaarten, tabellen en velden geeft).

- Pc (breder dan 900 px): witte zijbalk met logo, label TRANSPORTMANAGER en
  menu per groep; witte bovenbalk met zoekveld, gebruiker en vergrendelknop.
- Telefoon: blauwe bovenbalk met het witte logo en een vaste onderbalk
  (Start, Ritten, Uren, Planning/Meldingen, Meer).
- Logo's in `public/img/` (`logo.png`, `logo-wit.png`): het WorkPortal-logo
  met "TRANSPORT" in plaats van "PRODUCTIETECHNIEK". Geen payoff.
- App-iconen gelijk aan WorkPortal: rond (`wp-round-*`) voor Android/pc,
  vierkant (`wp-app-*`) voor iPhone. Appnaam "TransportManager - DVT".
- De service worker cachet bewust niets: altijd de actuele versie.

## Inloggen

Zonder wachtwoord, zoals WorkPortal: e-mailadres → code van 6 cijfers per
mail (10 minuten geldig) → pincode per apparaat (4–8 cijfers). Daarna opent
de app direct het pinscherm. Elke 14 dagen opnieuw een e-mailcode
(instelbaar). Na 5 foute pincodes is weer een e-mailcode nodig. Na 12 uur
vergrendelt de app automatisch (instelbaar). Het slotje rechtsboven
vergrendelt; "Ander account" / "Dit apparaat vergeten" wist het apparaat.

## Rechten

Functierollen: **Administratie**, **Directie**, **Planning**, **Chauffeur**
(met de rolkleuren van WorkPortal). Per functierol en module:
**Geen · Lezen · Bewerken · Beheer** (Beheer = ook verwijderen). Een
gebruiker kan meerdere rollen hebben; per module geldt het hoogste recht.
Per gebruiker kunnen extra rechten worden gegeven. "Beheerder" = overal
alle rechten. Wie de rol Chauffeur heeft, kan aan ritten worden gekoppeld.

| Module | Administratie | Directie | Planning | Chauffeur |
|---|---|---|---|---|
| Mijn werk (ritopdrachten, uren, meldingen) | Geen | Bewerken | Bewerken | Bewerken |
| Planning (dashboard & ritten) | Lezen | Beheer | Beheer | Geen |
| Weekoverzicht, financieel & prijscalculator | Beheer | Beheer | Bewerken | Geen |
| Wagenpark (voertuigen & incidenten) | Lezen | Beheer | Beheer | Geen |
| Relaties (klanten & tarieven) | Beheer | Beheer | Bewerken | Geen |
| Chauffeurs & uren | Bewerken | Beheer | Bewerken | Geen |
| Beheer (gebruikers, rechten & back-ups) | Beheer | Beheer | Geen | Geen |

**Gebruiker verwijderen** (Beheer → Gebruikers → gebruiker → *Gebruiker
verwijderen*, recht Beheer op de module Beheer): de gebruiker verdwijnt uit
Beheer en de keuzelijsten, wordt overal afgemeld en het e-mailadres is weer
vrij voor een nieuw account. Op de achtergrond blijft de naam bewaard, zodat
ritten, uren, incidenten en het logboek gewoon blijven kloppen. Jezelf
verwijderen kan niet; een beheerder kan alleen door een beheerder worden
verwijderd. Tijdelijk blokkeren = vinkje *Actief* uitzetten.

Aan te passen in **Beheer → Rechten per functierol**. Beheer heeft verder
de tabbladen Gebruikers (met apparaten afmelden), Instellingen (verifiëren,
vergrendelen, pincodelengte, testmail, status koppelingen), Back-ups en
Logboek.

## Chauffeursdashboard (Mijn dag)

Opgebouwd als het WorkPortal-dashboard: begroeting met datum en weeknummer,
een blauwe kaart *Vandaag* (status, sinds wanneer, voor welke opdrachtgever,
gewerkt / gereden / opdrachten vandaag), vier tegels (uren deze week met
balk t.o.v. 40 uur, gereden km deze week, geplande ritten, openstaand),
*Komende ritten & opdrachten* (ritten én openstaande stops uit routes) en
*Deze week* (staafjes per dag met uren en km, plus weektotaal).

Op de telefoon worden tabellen automatisch kaartjes (label links, waarde
rechts; lege waarden verborgen), staan formuliervelden en knoppen onder
elkaar over de volle breedte en hebben tussenkopjes vaste ruimte.

## Klant zoeken en direct aanmaken

Overal waar een klant / opdrachtgever gekozen wordt (rit,
urenregistratie, dagstaat) staat een zoekveld: typ een deel van de naam en
kies. Wie het recht **Bewerken op Relaties** heeft (standaard Directie,
Planning, Administratie en beheerders), ziet onderaan de lijst
*+ Nieuwe klant "…" aanmaken*: de klant wordt meteen aangemaakt en gekozen.
Adres, contactgegevens en tariefafspraken vul je later aan bij Klanten.
Chauffeurs kunnen wel zoeken, maar geen klanten aanmaken.

## Ritopdrachten voor de chauffeur (vanaf V7)

De chauffeur ziet zijn ritten onder **Ritten** met twee tabbladen:
**Actief** (lopende ritten en ritten van vandaag) en **Gepland** (komende
dagen). Elke rit is een kaart met Rit ID (oplopend ritnummer vanaf 1001),
naam, opdrachtgever, voertuig en aantal stops, een groene knop **Start met
de rit** en daaronder de genummerde stops (START, LADEN, LOSSEN) met adres,
tijdvenster en opmerking. De ronde blauwe pijl opent de navigatie
(Google Maps) naar die stop. Tijdens de rit rondt de chauffeur elke stop
af (per ongeluk afgerond? tik nogmaals om ongedaan te maken); de volgende
stop wordt gemarkeerd. Oude ritten met alleen een ophaal- en afleveradres
krijgen automatisch twee stops.

De module Sjablonen is in V7 verwijderd.

## Huidige locatie (pin-knop, vanaf V8)

In de urenregistratie staat rechts in elk plaatsveld een pin-knopje (dag
starten, aankomst bij een stop, opdracht afsluiten, volgende opdracht, en
vanaf V9 ook bij het corrigeren of toevoegen van een dag).
Tik erop: de telefoon geeft de GPS-positie door (eenmalig toestemming
geven), de app zoekt de plaats op en vult die in; het volledige adres staat
eronder ter controle. Opzoeken gaat via OpenRouteService (ORS_API_KEY) en
anders via OpenStreetMap. Werkt alleen via https (de echte app-URL).

## Urenregistratie: afgeronde dag (vanaf V9)

Een afgeronde dag toont een blauwe dagkop (gewerkt, gereden, pauze,
diensttijd, km/liter), het verloop per opdracht (start → stops → einde) en
een ingeklapt blok **Dag corrigeren**. Het correctieformulier is per opdracht
opgebouwd als tijdlijn: begin (plaats, tijd, km), stops en einde, met
daaronder brandstof en bijzonderheden. Tijdvelden passen nu ook op de
iPhone binnen de kolom.

## Vergrendelen met pincode (vanaf V10)

De app vergrendelt na het ingestelde aantal uren **zonder gebruik** (Beheer →
Instellingen, standaard 12); zolang je de app gebruikt schuift die tijd mee.
Komt de chauffeur terug in de app en is die inmiddels vergrendeld, dan gaat
het scherm meteen naar de pincode (de app controleert dat bij terugkeren via
`/sessie/status`). Na het invoeren van de pincode kom je terug op de pagina
waar je was, ook als je net op een knop had getikt. Pagina's worden niet meer
uit het geheugen van de telefoon getoond (`Cache-Control: no-store`).

## PDF-proef: controle op inhoud (V125)

- Manier C gaf 404 (PUT Files bestaat niet); manier D (ook via Files) vervalt. Volgende: E (JSON met base64), daarna B (ruwe PDF).
- Na een geslaagde poging downloadt de app de bijlage terug en controleert of het echt de PDF is (niet alleen een lege bijlage met de naam).
- Foutpagina's van Reeleezee (HTML) worden als korte melding getoond ("dit adres bestaat niet").

## PDF-proef: andere volgorde (V124)

- Reeleezee gaf op manier A (multipart) 415: Uploads verwacht waarschijnlijk JSON. Nieuwe volgorde: C (bestand via Files + koppelen met JSON), D (idem als octet-stream), E (JSON met base64), B (ruwe PDF).
- Geeft Files een token terug, dan wordt dat meegegeven bij het koppelen.

## PDF's als bijlage in Reeleezee (V123)

- Bevestigd in Reeleezee: bijlagen staan onder {admin}/SalesInvoices/{id}/Uploads; downloaden via {admin}/Files/{bijlage}/Download.
- Beheer → Koppelingen → Reeleezee → "PDF's in Reeleezee": eerst een proef op één factuur. Elke klik probeert één manier (A multipart, B ruwe PDF, C via Files + koppelen), nooit automatisch opnieuw en minstens een minuut ertussen (blokkade Reeleezee). Na elke poging controleert de app (alleen lezen) of de bijlage er staat.
- Werkt een manier, dan onthoudt de app die: nieuwe facturen krijgen automatisch hun PDF na het versturen naar Reeleezee, en met één knop gaan de PDF's bij bestaande facturen (stopt bij de eerste fout; slaat facturen over waar al een PDF met hetzelfde nummer hangt).
- Voortgang van proef en bulk in een pop-up.

## Factuur onderzoeken in Reeleezee met pop-up (V122)

- Beheer → Koppelingen → Reeleezee → Controle: factuurnummer invullen, "Factuur onderzoeken". Er opent een pop-up met de voortgang per stap en daarna de uitkomst, met een knop Kopiëren.
- Onderzoekt (alleen lezen): de factuur, de bijlagen (UploadList) en per bijlage waar die op te vragen is, onderdelen van de factuur en toegestane acties. Vindt ook facturen die alleen in Reeleezee staan.
- De vorige uitkomst blijft onder "Vorige uitkomst" staan.

## Live zoeken en terugknop (V121)

- Zoeken per kolom zoekt meteen tijdens het typen (zonder Enter en zonder dat de pagina herlaadt).
- Zoekvelden netjes uitgelijnd onder de kolomkoppen, als één kopblok.
- Factuurkaart: knop "← Terug" naar de lijst, met hetzelfde tabblad en dezelfde zoekvelden als waar je vandaan kwam.

## Zoeken per kolom bij facturen (V120)

- Tabbladen Open, Betaald en Alle: onder elke kolomkop een zoekveld (nummer/boekstuk/referentie, klant, factuurdatum, vervaldatum, bedrag) en een keuzelijst voor status (verstuurd, definitief, betaald, vervallen, facturen, credits, uit Reeleezee).
- Enter in een zoekveld of een keuze in de statuslijst zoekt meteen; zoekt in de hele database (max. 300 resultaten). "Zoekvelden wissen" zet alles terug.
- Datum zoeken als dd-mm-jjjj of een deel daarvan (bijv. 12-2026); bedrag met of zonder komma.

## Openstaand inclusief creditfacturen (V119)

- "Openstaand" en het tabblad Open tellen nu ook openstaande creditfacturen mee (negatief), net als Reeleezee. Bij deels betaalde facturen telt het restbedrag uit Reeleezee.
- Onder het bedrag: "18 facturen en 2 creditfacturen".

## Overtocht-grens instelbaar (V118)

- Beheer → Instellingen: "Boot-/treinovertocht telt als rust vanaf (minuten)", standaard 120. 0 = elke overtocht is rust.
- Na wijzigen worden alle ritten die nog niet gefactureerd zijn opnieuw doorgerekend.

## Boot- en treinovertocht (V117)

- Een overtocht (stop met activiteit Bootovertocht, Treinovertocht, veer, ferry, tunnel, shuttle) van 2 uur of langer telt als rust: niet bij de gewerkte uren, niet in urenbeheer, niet op de factuur. Korter dan 2 uur telt gewoon als werktijd.
- Een overtocht die over middernacht is gesplitst, wordt als één geheel beoordeeld (deel op de dag ervoor/erna telt mee voor de 2 uur).
- Op de dag een tegel "Overtocht"; op de factuur bij regie: "… pauze 30 min, overtocht 12 u 15 min" (tijden kloppen met de gefactureerde uren). Bootkosten zelf blijven een kostenpost (veerboot).
- Rijtijden: een overtocht telt als rustmoment.
- Bij de eerste start worden open regieritten eenmalig herberekend.

## "Al gefactureerd": factuur kiezen (V116)

- De knop "Al gefactureerd" bij Klaar om te factureren opent een keuzescherm: kies de factuur waar de rit, zending, dag of verzamelfactuur al op staat. Eerst de facturen van dezelfde klant, met "Alle facturen tonen" en zoeken op nummer, klant of referentie (ook facturen uit Reeleezee).
- Na kiezen staat het op gefactureerd en is het gekoppeld aan die factuur (op de ritpagina zie je het factuurnummer; in het logboek van de factuur staat de koppeling).
- "Op gefactureerd zetten zonder factuur" blijft mogelijk voor facturen die niet in de app staan.

## Opmerkingen duidelijk op de factuur (V115)

- Opmerkingen staan op de factuur-PDF in een eigen blok onder de totalen, met een grijze kop "Opmerkingen" (Bemerkungen / Remarks / Remarques bij andere talen). Past het niet, dan loopt het door op de volgende pagina met "(vervolg)".
- De betaaltekst wordt niet meer over twee pagina's verdeeld.

## Kosten altijd uitgeklapt (V114)

- De kaart Kosten op de ritpagina is altijd open, net als Registratie.
- Bon, wijzigen en verwijderen als knopjes in één kolom, zodat alles in de smalle kolom past.

## Ritkosten op de factuur bij regie (V113)

- Bij een regierit komen ritkosten als eigen regel op de factuur ("Veerboot – 21-12-2026 – Veer"), grootboek 8030 (anders 8000), bedrag excl. btw.
- Per kostenpost een vinkje "Doorbelasten aan de klant"; standaard aan, behalve diesel en AdBlue. Badge "op factuur" in de kostenlijst.
- Opbrengst van de regierit telt de doorbelaste kosten mee.
- Staat de rit op een conceptfactuur, dan worden de regels van die rit in het concept automatisch opnieuw opgebouwd na het toevoegen, wijzigen of verwijderen van kosten.

## Ritkosten aanpassen en omschrijving op eigen regel (V112)

- Factuurregel ritregistratie: omschrijving van de rit op een eigen regel tussen datum/tijd en Laden/Lossen.
- Ritkosten (nacalculatie) toevoegen, wijzigen (potloodje) en verwijderen zolang de rit niet op een definitieve factuur staat (ook als hij op een conceptfactuur staat). Kostprijs van de rit wordt bijgewerkt; de opbrengst blijft gelijk.
- Meldingen na opslaan staan nu goed vóór het #anker in de adresregel.

## Factuurregel bij ritregistratie (V111)

- Tussen haakjes staat nu de omschrijving van de rit (bijv. "Pendel") in plaats van waar de chauffeur begon en stopte (bijv. "Vuren – Dodewaard").
- Tijden op de factuur afgerond op kwartieren en kloppend met de gefactureerde uren: begin op het dichtstbijzijnde kwartier, pauze op een kwartier (minimaal 15 min), eind = begin + uren + pauze. Voorbeeld: 12:41–17:52, pauze 26 min, 4:45 u → 12:45–18:00, pauze 30 min.
- Geldt voor nieuwe (concept)facturen; een bestaand concept opnieuw maken om de nieuwe tekst te krijgen.

## Nooit dubbel crediteren (V110)

- Een factuur kan nooit voor meer worden gecrediteerd dan het factuurbedrag: alle definitieve creditfacturen samen mogen niet hoger zijn dan de factuur.
- Per rit, uur of zending: wat al gecrediteerd is, kan niet nog een keer worden gecrediteerd.
- Volledig gecrediteerd → de knop "Crediteren" verdwijnt en de actie wordt geweigerd. Op de factuur staat het totaal gecrediteerde bedrag en wat er nog te crediteren valt.
- De controle zit bij het definitief maken (binnen dezelfde databasetransactie als het nummer) en ook al bij "ter goedkeuring aanbieden".
- Een creditfactuur moet een negatief totaal hebben.

## Reeleezee: geen "referentie bestaat al" meer (V109)

- Het Reeleezee-id van een factuur wordt nu vastgelegd vóór het versturen. Komt het antwoord van Reeleezee niet (op tijd) terug, dan werkt een volgende poging dezelfde factuur bij in plaats van een tweede aan te maken.
- Meldt Reeleezee toch "bestaat al" (of komt er geen antwoord), dan zoekt de app (alleen lezen) de factuur op in Reeleezee op id of op factuurnummer + bedrag, koppelt hem en maakt hem zo nodig definitief.
- Na het aanmaken kijkt de app bij "niet gevonden" nog twee keer na een paar seconden; is hij dan nog niet zichtbaar, dan volgt een waarschuwing en koppelt de app hem later automatisch (elke 30 minuten of met "Status uit Reeleezee ophalen").
- Eén verzending per factuur tegelijk (dubbelklik of automatisch + knop geeft geen tweede verzending).

## Reeleezee: waar staat het e-mailadres? (V108)
- "Voorbeeld ophalen" (Beheer → Koppelingen → Reeleezee) toont nu ook een relatie met e-mailadres volledig ($expand=*) en de contactpersonen, om e-mail ook naar Reeleezee te kunnen sturen. Alleen lezen.

## Relaties-sync: factuur-e-mail niet meer teruggezet (V107)
- Een in de app gewijzigd factuur-e-mailadres werd bij de tweede sync teruggezet naar het adres uit Reeleezee. De sync onthoudt nu het Reeleezee-adres en neemt het alleen over als het in Reeleezee echt is gewijzigd of als het in de app leeg is.

## Tijden in Nederlandse tijd (V106)
- Logboek van facturen, back-ups, meldingen en incidenten tonen de tijd nu in Nederlandse tijd (was UTC, een uur te vroeg; in de zomer twee uur).

## Factuurgegevens: velden recht naast elkaar (V105)
- "Uw referentie" en "Onze referentie" staan weer op één hoogte, ook bij "per regel" (uitleg staat nu onder het veld).

## Referentie op de voorkant of per regel (V104)
- Bovenaan de factuurkaart: "Referentie op de factuur" – Op de voorkant (hoofdniveau) of Per regel (regelniveau).
- Elke factuurregel heeft een eigen referentieveld (rit- of zendingreferentie wordt automatisch ingevuld).
- Per regel: onder elke regel "Uw referentie: …" (PDF, e-factuur, Reeleezee) en niet bovenaan. Voorkant: één referentie bovenaan.
- Verschillende referenties op één factuur → automatisch "Per regel"; één referentie → op de voorkant.

## Groupage: zendingen van één klant op één factuur (V103)
- Meerdere zendingen van dezelfde klant op één rit komen samen op één factuur, met per zending een eigen regel (laden, lossen, pallets en per regel de referentie). "Uw referentie" bovenaan bevat alle referenties.
- Klaar om te factureren toont zo'n groep als één item ("Rit 1200 · 2 zendingen"); "Liever per zending een aparte factuur" kan nog steeds. "Al gefactureerd" werkt voor de hele groep.
- Andere klanten op dezelfde rit krijgen hun eigen factuur.

## Factuur opnieuw naar klant (V102)
- Op elke verstuurde/definitieve/betaalde factuur: "Opnieuw naar klant sturen" met e-mailadres (aan te passen, meerdere mogelijk) en optioneel kopie naar vaste cc.
- Gaat alleen naar de klant (niet naar de Reeleezee-inbox of de API); nummer, status en Reeleezee blijven ongewijzigd. App-facturen met PDF + XML (UBL), facturen uit Reeleezee met de PDF van Reeleezee.

## Grootboeknummers alleen uit Reeleezee (V101)
- De grootboek-sync verwijdert rekeningen die alleen in de app staan (alleen als Reeleezee echt een rekeningschema teruggeeft). Factuurregels op zo'n rekening houden hun bedrag; de rekening valt weg.
- Met een Reeleezee-koppeling zijn nummer, naam en actief niet meer in de app te wijzigen en kun je geen nieuwe rekening toevoegen; soort, standaard btw en toelichting wel.
- Standaardrekening voor nieuwe regels: 8000, anders de eerste actieve omzetrekening.

## Grootboek-sync met Reeleezee (V100)
- Facturatie → Grootboek → "Sync met Reeleezee" (en elk half uur). Reeleezee is leidend: rekeningen op nummer gekoppeld, namen overgenomen, nieuwe toegevoegd, in Reeleezee gearchiveerde rekeningen hier niet-actief. Niets wordt verwijderd; rekeningen die alleen in de app staan, worden apart getoond.
- Actieve omzetrekeningen worden automatisch gekoppeld voor de factuurregels die naar Reeleezee gaan.
- De app zoekt zelf het juiste adres van het rekeningschema in Reeleezee en onthoudt het.

## Factuurregels met datum buiten ritten om (V99)
- Bij facturen die niet uit een rit of zending komen, staat de datum van de regel vóór de omschrijving ("18-12-2026 – Huur trailer"), op de PDF, in de e-factuur en in Reeleezee. Staat de datum al in de omschrijving (urenregels), dan niet dubbel. Duits: 18.12.2026, Engels: 18/12/2026.

## Reeleezee: bijlagen onderzoeken (V98)
- "Voorbeeld ophalen" kan een gekozen factuurnummer bekijken en toont de UploadList (bijlagen) van die factuur volledig, plus Uploads-onderdelen. Nodig om de app-PDF als bijlage aan de Reeleezee-factuur te koppelen.

## Verkoopfacturen: sync met Reeleezee in twee richtingen (V97)
- App → Reeleezee: zoals V95/V96 (na versturen, direct definitief).
- Reeleezee → app: knop "Sync met Reeleezee" op Facturatie (en elke 30 minuten). Alle definitieve verkoopfacturen uit Reeleezee die nog niet in de app staan, komen erin met klant, regels, bedragen, status, boekstuknummer en de PDF van Reeleezee. Facturen die al in de app stonden (zelfde nummer en bedrag) worden alleen gekoppeld.
- Facturen uit Reeleezee zijn in de app alleen in te zien (badge "uit Reeleezee" / "RLZ"); status en betaling komen uit Reeleezee.
- Beheer → Koppelingen → Reeleezee → Voorbeeld ophalen zoekt ook waar Reeleezee PDF's en bijlagen bewaart (voor het later meesturen van de app-PDF).

## Facturatie: status en boekstuknummer uit Reeleezee (V96)
- Per factuur: "Reeleezee: Openstaand · boekstuk RLZ-01-… · nog open € …" (Concept / Openstaand / Deels betaald / Betaald / Niet meer in Reeleezee). Boekstuknummer ook in het facturenoverzicht.
- Knop "Status uit Reeleezee ophalen" per factuur; "Status uit Reeleezee" op Facturatie werkt alle facturen bij (ook elk half uur).
- In Reeleezee verwijderd → de app ziet dat en de factuur kan opnieuw worden verstuurd ("Opnieuw naar Reeleezee"). Staat hij er nog definitief, dan meldt de app het boekstuknummer en stuurt niets.

## Facturatie klaar met Reeleezee (V95)
- Standaard: facturen gaan na versturen (of "definitief maken" zonder mail) automatisch naar Reeleezee en worden daar direct definitief. De melding na versturen zegt of dat gelukt is.
- Betaalstatus uit Reeleezee: elk half uur en met de knop "Betaalstatus uit Reeleezee" op Facturatie. Betaald in Reeleezee → betaald in de app (ook oudere facturen, gevonden op factuurnummer + bedrag).
- Hele route getest: losse factuur → regels → aanbieden → goedkeuren → versturen → Reeleezee definitief → betaald.

## Relaties-sync: gearchiveerd in Reeleezee (V94)
- Reeleezee laat gearchiveerde relaties weg uit de lijst. Ontbreekt een gekoppelde relatie, dan vraagt de app hem apart op; gearchiveerd of verwijderd in Reeleezee → ook gearchiveerd in de app (niet meer opnieuw aanmaken).
- Gearchiveerde relaties in de app worden nooit nieuw in Reeleezee aangemaakt.

## Relaties archiveren in plaats van verwijderen (V93)
- Net als in Reeleezee: relaties worden niet verwijderd maar gearchiveerd (knop Archiveren in de lijst en op de relatie; Terughalen in "Gearchiveerd").
- Gearchiveerde relaties staan niet in de lijsten en niet in de keuzes bij nieuwe ritten, uren en facturen; bestaande ritten/dagen behouden hun relatie.
- Sync met Reeleezee neemt archiveren in beide richtingen mee (IsArchived). Totalen tellen alleen actieve relaties.

## Relaties: tabbladen Klanten en Leveranciers (V92)
- Relaties heeft twee tabbladen: Klanten en Leveranciers, elk met eigen totaal. "+ Nieuwe klant" / "+ Nieuwe leverancier" maakt direct de juiste soort aan.

## Koppelingen onder Beheer (V91)
- Nieuw tabblad Beheer → "Koppelingen (API's)": status van Reeleezee, e-mail, OneDrive, pushmeldingen, routeberekening, adres zoeken en KvK/btw via Google, met knoppen om in te stellen.
- De Reeleezee-instellingen en "Relaties koppelen" staan nu onder Beheer → Koppelingen → Reeleezee (recht: Beheer). Oude adressen onder Facturatie sturen automatisch door.
- Beheer → Instellingen toont alleen nog de app-instellingen en systeeminfo.

## Relaties-sync: "Sorteer alfabetisch op" = naam (V90)
- De sync zet in Reeleezee het veld "Sorteer alfabetisch op" (SearchName) gelijk aan de naam, ook bij nieuw aangemaakte relaties en bij elke naamswijziging.

## Relaties: klanten en leveranciers (V89)
- Menu en pagina heten "Relaties", met tabbladen Alle / Klanten / Leveranciers en totalen onderaan.
- Twee soorten: Klant en Leverancier. Bestaande "transporteurs" (opdrachtgevers waarvoor we rijden) zijn bij het opstarten omgezet naar Klant.
- Leveranciers staan niet in de klantkeuze bij ritten, uren en facturen.
- Sync met Reeleezee ook voor leveranciers (Reeleezee "Vendors"); totalen per soort.

## Relaties: totalen (V88)
- Klantenlijst: totaal aantal relaties (klanten/transporteurs) onderaan.
- Sync met Reeleezee: blok "Totalen" met relaties in de app, in Reeleezee en gekoppeld, plus wat nog niet gekoppeld is.

## Relaties-sync: e-mail alleen van Reeleezee naar de app (V87)
- In Reeleezee hoort het e-mailadres bij een contactpersoon en is het via de API niet te schrijven. E-mail gaat daarom alleen van Reeleezee naar de app (als de app leeg is of het adres in Reeleezee gewijzigd is); verschillen worden alleen getoond.

## Relaties-sync: e-mail onderzoeken (V86)
- Reeleezee neemt het e-mailadres niet over via de relatie zelf. Een veld dat Reeleezee niet overneemt, wordt niet steeds opnieuw geprobeerd maar apart getoond ("Nog niet mogelijk").
- "Voorbeeld ophalen" (Facturatie → Reeleezee) toont nu ook een relatie met e-mail volledig en de onderdelen Addresses, CommunicationChannels, EmailAddresses, Contacts, ContactPersons, om te zien waar Reeleezee het e-mailadres bewaart.

## Relaties-sync: lege velden wissen niets (V85)
- Is een veld aan één kant leeg, dan wordt die kant gevuld; een leeg veld wist nooit iets aan de andere kant (zelfde regel als: verwijderen gaat niet mee).
- Na het bijwerken controleert de sync of Reeleezee de wijziging echt heeft overgenomen; zo niet, dan een melding bij "Laatste sync" en komt de regel de volgende keer terug.

## Relaties: sync met Reeleezee in beide richtingen (V84)
- Klanten → knop "Sync met Reeleezee" (src/rlzsync.js). Eerst een voorbeeld van alles wat er gebeurt, dan uitvoeren.
- Per veld (naam, adres, postcode, plaats, KvK, factuur-e-mail) vergeleken met de stand van de vorige sync: alleen in de app gewijzigd → naar Reeleezee, alleen in Reeleezee gewijzigd → naar de app, beide anders → jij kiest.
- Nieuwe klanten in de app komen in Reeleezee (transporteurs niet); nieuwe relaties in Reeleezee komen als klant in de app. Verwijderen/archiveren gaat nooit mee.
- Na de eerste geslaagde sync automatisch: elk half uur en 15 seconden na het opslaan van een klant.

## Reeleezee: relaties koppelen en direct definitief (V83)
- Facturatie → Reeleezee → Relaties koppelen: per klant de Reeleezee-relatie kiezen (voorstel op KvK of naam), of "Nieuw aanmaken" met naam, adres, postcode, plaats, e-mail en KvK.
- De app maakt nooit meer zelf een lege klant aan: zonder zekere match eerst koppelen.
- Optie "Facturen in Reeleezee direct definitief maken" (actie 17 via de API), zodat ze net als handmatig gemaakte facturen in het overzicht staan. Definitieve facturen worden niet meer bijgewerkt.

## Reeleezee: vergelijking voor diagnose (V82)
- "Voorbeeld ophalen" toont de 15 nieuwste verkoopfacturen kort (status, soort, herkomst), de laatst via de app verstuurde factuur met de toegestane acties, en één andere factuur volledig ter vergelijking.

## Reeleezee: controle na versturen (V81)
- Na het aanmaken haalt de app de factuur direct terug uit Reeleezee. Niet gevonden = rode melding in plaats van groen.
- Facturatie → Reeleezee → "Laatste verzending": precies wat de app stuurde en wat Reeleezee terugstuurde.

## Reeleezee: percentages als fractie (V80)
- Reeleezee geeft btw-percentages als 0.21; de app rekent dat om naar 21%. Voorstel kiest het gewone NL-tarief (niet vooruit/achteraf/auto/EU), verlegd en vrijgesteld ook op naam.

## Reeleezee: betere btw-voorstellen (V79)
- Btw-percentage wordt ook uit de naam gehaald ("(21%)"); tarieven als "BTW-bedrag zelf specificeren" worden niet meer voorgesteld.
- Bij geen omzetrekeningen toont de pagina de reden van Reeleezee.

## Reeleezee API-koppeling en veiligheidscontrole (V78)

**Reeleezee (Facturatie → Reeleezee, alleen Beheer)**
1. Inloggen met een Reeleezee-gebruiker met API-toegang. Het wachtwoord wordt versleuteld opgeslagen (AES-256-GCM, sleutel afgeleid van `/data/secret_key`) en nooit meer getoond.
2. Administratie kiezen; de app haalt btw-tarieven en grootboekrekeningen op.
3. Btw-soorten en omzetrekeningen koppelen (voorstel staat al klaar). Optioneel: facturen na versturen automatisch naar Reeleezee.
4. Per definitieve factuur: knop **Naar Reeleezee (API)**. De factuur komt als concept-verkoopfactuur in Reeleezee; de klant wordt op naam gezocht of aangemaakt. Opnieuw versturen werkt hetzelfde concept bij (vaste id), geen dubbele facturen.
- "Voorbeeld ophalen" toont (alleen lezen) de nieuwste verkoopfactuur uit Reeleezee, om veldnamen te controleren.
- Netjes voor Reeleezee: aanroepen één voor één met ruim een seconde ertussen, nooit automatisch opnieuw proberen, na 2 mislukte opdrachten binnen een minuut even stoppen (Reeleezee blokkeert anders de login 10 minuten).
- De e-mail naar de Reeleezee-inbox en de XML-download blijven bestaan.

**Veiligheidscontrole**
- Volledige controle: inloggen/sessies, rechten per pagina en per record, CSRF, SQL, XSS (aanvalstekst in alle tekstvelden + crawler over alle pagina's), uploads/viewers, SSRF, headers, afhankelijkheden (npm audit: 0 kwetsbaarheden), Docker-afscherming.
- Aangescherpt: inlogcodes raden vanaf veel netwerken tegelijk wordt na 40 foute codes per account per dag geblokkeerd (pincode-inloggen blijft werken); website-opzoeken weigert nog meer interne/speciale adresreeksen.

## Zending kiezen bij documenten: van → naar (V77)

- Keuzelijst "Bij zending" (document scannen op een groupage-rit) toont per
  zending: klant — laadplaats → losplaats · pallets · referentie · omschrijving.
  plaatsKort() in ritten.js haalt de plaats uit het adres (slaat NL/BE/DE/
  Ierse/UK-postcodes, landen en "Co. …" over).

## Lopende rit over middernacht per dag gesplitst (V76)

- splitsLopendeOverMiddernacht(): een deel dat nog loopt en over middernacht
  (NL) gaat, wordt bij opstarten en elke 2 minuten gesplitst: oude dag tot
  24:00 (afgerond), nieuwe dag vanaf 00:00 en loopt door. Meerdere nachten =
  meerdere dagen. Een open stop (bijv. pauze) loopt mee en staat op de nieuwe dag
  weer open. Uurkaart en dagpagina's tonen zo per dag de juiste uren, ook
  terwijl de rit nog loopt.
- Afgesplitste stop over middernacht onthoudt zijn vertrekdag (dag_vertrek).
- Hele dag wordt getoond als 00:00–24:00.

## Stoptype "Lossen en laden"; einde heet "Stop" (V75)

- Nieuw type **Lossen en laden** (icoon pijl omhoog + omlaag, groen): knop bij
  Aankomst, keuzelijst activiteiten, en als geplande ritstop (type `lossenladen`;
  afleverbevestiging naar de klant ook bij dit type).
- In het verloop heet het einde van een rit nu **Stop** (was Thuiskomst).

## Stoptypes bootovertocht en treinovertocht (V74)

- Nieuwe stoptypes met eigen icoon en kleur: **Bootovertocht** (bootje; ook
  "veerboot", "ferry") en **Treinovertocht** (treintje; ook "Eurotunnel",
  "shuttle"). Als knop bij "Aankomst bij volgende stop" en in de keuzelijst.

## Tijdsverschil (bijv. Engeland) en stoppen met stopplaats + tijd (V73)

- Tijden worden lokaal opgeslagen met een tijdverschil t.o.v. Nederland
  (`dagregels.tv`, `opdrachten.start_tv`, `opdrachten.eind_tv`, minuten; Engeland −60).
  opdrachtTijdlijn() rekent in NL-tijd (NL = lokaal − verschil), dus uren, pauze,
  volgorde van stops en middernacht kloppen ook als je Engeland in/uit rijdt.
- De telefoon stuurt zijn eigen tijdverschil mee (app.js, verborgen veld
  `tijdverschil` op alle /chauffeur/uren-formulieren); melding bovenaan als de
  telefoon niet op NL-tijd staat. Start, aankomst, vertrek en stoppen worden in
  de lokale klok vastgelegd.
- Dag corrigeren: per start, stop en stopplaats een keuze **Tijdzone**
  (NL-tijd, −1 uur Engeland/Ierland/Portugal, +1 uur …); automatische datum
  rekent mee. Verloop toont "lokaal −1u"; dagkop toont "NL-tijd".
- Stoppen: velden **Stopplaats** en **Tijd van stoppen** (leeg = nu). Een latere
  tijd mag (klant betaalt tot thuis), ook als je intussen een nieuwe rit start.
  Niet vóór de laatste stop (melding).
- Overlappende delen op één dag tellen in gewerkte uren (dagkop, uurkaart,
  Urenbeheer-lijst) één keer (dubbeleMinuten in tijd.js); per rit blijven de
  uren volledig voor de factuur. Uurkaart toont "Overlap (niet dubbel geteld)".

## Datum, tijden en pauze op de factuurregel (V72)

- Uren op een klant: "Uren 01-09-2026 08:00–12:00, pauze 30 min – <omschrijving> – <chauffeur>".
- Regierit per dag: "Rit 1008 – <naam> – 10-12-2026 13:31–15:15, pauze 15 min (route)".
  Pauze-woord in de taal van de klant (pauze/Pause/break/pause). Over middernacht: "(+1)".
- Geldt voor nieuw gemaakte facturen; bestaande concepten blijven zoals ze zijn.

## Tarief alleen door kantoor (V71)

- Urenregistratie (personeel): geen tariefkeuze meer. Bij boeken op een klant
  wordt automatisch het enige actieve tarief met werktype "Uren op klant"
  gebruikt; anders blijft het leeg (zichtbaar als "geen tarief" bij Vrijgeven).
- Dag corrigeren: tariefkeuze alleen voor kantoor; een chauffeur wijzigt het
  tarief niet.
- Urenbeheer (kantoor): per uurregel op een klant een keuzelijst Tarief
  (POST /planner/uren/kaart/:id/regel/:opdracht/tarief).

## Vrijgeven: standaard vanaf oudste open regel (V70)

- /facturatie/vrijgeven begint standaard bij de oudste rit of uurregel die nog
  open of vrijgegeven staat (i.p.v. altijd 62 dagen terug), zodat de melding
  op Facturen en de lijst hetzelfde aantal tonen.
- De melding op Facturen telt nu met dezelfde voorwaarden als de lijst.

## Tariefafspraken wijzigen en werktype (V69)

- Bij een relatie: knop **Wijzigen** per tariefafspraak (naam, werktype, type,
  bedragen, actief). POST /planner/klanten/:id/tarieven/:tid/bewerken.
- Nieuw veld **Werktype** (`tariefafspraken.werktype`): Rit regie, Rit vast of
  Uren op klant. Bestaande afspraken: vast per rit → Rit vast, rest → Rit regie.
- Gebruik: uren op klant tonen alleen werktype "Uren op klant"; nieuwe rit toont
  bij Regie alleen "Rit regie" en bij Vast alleen "Rit vast". Automatisch tarief
  bij klanturen alleen uit werktype "Uren op klant".

## Tarief kiezen bij klanturen en regieritten (V68)

- Uren op een klant: keuzelijst **Tarief** met de tariefafspraken van de gekozen
  klant (en algemene). Eén tarief = automatisch; meer = verplicht kiezen
  (server: fout 'tarief'). Ook bij Dag corrigeren (alle blokken sturen
  opdracht_tariefafspraak_id mee, zodat de volgorde klopt) en bij het wijzigen
  van de kostenplaats in Urenbeheer (tarief van die klant of automatisch).
- Nieuwe rit / rit wijzigen: **Tariefafspraak (optioneel)** bij Prijs; kiezen
  zet vast/regie, de regiesoort en vult de prijzen in (aan te passen). Wordt
  bewaard in `ritten.tariefafspraak_id`.
- app.js: filterTarieven() (select[data-tarief-klant] / opdracht_kp →
  select[data-tarief-voor-klant]); data-tarief-vult-rit vult het ritformulier.

## Al gefactureerd zetten vanuit Vrijgeven (V67)

- Op /facturatie/vrijgeven bij "Nog vrij te geven" en "Vrijgegeven, nog niet
  gefactureerd" een knop **Al gefactureerd**: geselecteerde uurregels (en ritten)
  op factuur_status 'gefactureerd' (buiten de app om). Gelogd met de ids.
  Terugzetten van uren kan via Weekoverzicht (terugzetten).

## Vrijgeven: sorteren op kolom (V66)

- Dubbele tabbalk op de vrijgeefpagina weg.
- Tabellen Ritten en Uren zijn sorteerbaar: klik op Datum (op echte datum,
  ▲/▼), Rit, Chauffeur, Klant, Omschrijving, Tarief, Uren of Bedrag.
  Algemeen: `<table class="sorteerbaar">` + `th[data-sorteer=tekst|getal]` +
  optioneel `td[data-waarde]` (public/app.js). Standaard oud → nieuw.

## Klanturen vrijgeven makkelijk te vinden (V65)

- Facturatie heeft een tab **Uren & ritten vrijgeven** (/facturatie/vrijgeven);
  die pagina was er wel, maar nergens gelinkt.
- Facturen-overzicht toont een melding met het aantal urenregels op klanten
  dat op vrijgeven wacht, met een link.
- Tabel Uren op de vrijgeefpagina toont de omschrijving; "geen tarief" legt uit
  dat er een uurtarief voor de klant nodig is (Relaties → Tarieven).

## Afgesloten dag weer openzetten (V64)

- Op een afgesloten dag (kantoor: dagpagina in Urenbeheer; chauffeur: Urenregistratie
  vandaag en dagdetail) staan de knoppen **Dag weer openzetten** en, als het
  laatste deel een rit is, **Dag + rit <nr> weer open**.
- Alleen dag: werkdag weer "bezig", eindtijd leeg; er kan weer op worden
  geregistreerd (bij vandaag verschijnt het startscherm weer).
- Met rit: het laatste rit-deel loopt weer (eindtijd, eindplaats, km-stand
  leeg), de rit staat weer op onderweg (vrijgegeven → open).
- Niet mogelijk als de dag of rit op een factuur staat, de rit geannuleerd is,
  de chauffeur nu al ergens anders rijdt of een andere chauffeur op die rit rijdt.
  Chauffeur alleen binnen zijn correctietermijn; kantoor altijd.
- Routes: POST /chauffeur/uren/:id/heropenen en
  /planner/chauffeurs/:cid/uren/:wid/heropenen (veld ook_rit 0/1), heropenWerkdag().

## Kosten-pop-up, "rijdt nu" en dagtijden (V63)

- Kosten op een rit: geen pijltje meer, grote knop "+ Kosten" die een klein
  pop-upvenster (dialog) opent met de kostensoorten, bedrag, datum,
  omschrijving en bon; Annuleren/✕/klik ernaast sluit. Link "Kosten boeken"
  vanuit Urenregistratie opent hem direct (#kosten-boeken).
- "Rijdt nu" kan niet meer ontstaan door Dag corrigeren: een nieuw deel zonder
  eindtijd is alleen "bezig" op de lopende dag van vandaag als de chauffeur
  nergens anders rijdt; anders afgerond. Een deel dat een eindtijd krijgt, wordt
  afgerond. herstelOnmogelijkRijden() ruimt bij opstarten en na elke correctie
  op: deel met eindtijd = afgerond; per chauffeur blijft alleen het nieuwste
  open deel open.
- Begin- en eindtijd van een dag worden herberekend uit de delen
  (herberekenWerkdagTijden), na corrigeren, na uren boeken en eenmalig bij
  opstarten voor afgeronde dagen.
- Lege nieuwe regel in Dag corrigeren wordt niet meer opgeslagen.

## Groupage: klanten van de zendingen tonen (V62)

- Een groupage-rit heeft geen eigen klant. Waar de klant van een rit-deel wordt
  getoond (dagpagina, verloop, Urenbeheer, per-dag-overzichten) staat nu
  "Groupage: <klanten van de zendingen>" in plaats van leeg/onbekend.
- In de keuzelijsten (Dag corrigeren, Urenbeheer) staat een groupage-rit als
  "<ritnummer> – Groupage".

## Uren op klant/intern zonder stops; terug naar uurkaart (V61)

- Klant en intern zijn een eenvoudige boeking: datum, van, tot, pauze (min),
  omschrijving en opmerking (POST /chauffeur/uren/boeken, boekEenvoudigeUren).
  Geen starten/stoppen, geen stops of km. Tot vóór van = over middernacht
  (eind_dag 1, niet gesplitst). Overlap met een rit of andere uren op die dag
  wordt geweigerd; pauze mag niet langer zijn dan de gewerkte tijd.
- Kolommen `opdrachten.pauze_minuten` en `opdrachten.opmerking`; de pauze telt
  mee in berekenOpdrachtTotalen (dus ook in Urenbeheer en op de factuur).
- Dag corrigeren: klant/intern-regels tonen alleen kostenplaats, omschrijving,
  van, tot, pauze en opmerking. Formuliervelden per blok altijd gelijk.
- Let op: veldnamen "van"/"tot" worden door de beveiliging als datum
  behandeld; tijdvelden heten daarom van_tijd/tot_tijd.
- Dag in Urenbeheer: bovenaan de uurkaart (nummer, week, medewerker) met
  "Terug naar uurkaart"; Terug en Dag verwijderen gaan naar de uurkaart.

## XML voor Reeleezee (V60)

- Nieuw formaat `maakReeleezeeXml` (src/factuurdocument.js): exact de opbouw van
  Reeleezee's eigen export (UBL 2.0, CustomizationID 1.9, ProfileID NL), nagebouwd
  op Factuur_20260109.xml uit Reeleezee en daarmee vergeleken (identiek op de
  digitale handtekening na); voldoet aan het UBL 2.0-schema.
- Factuurkaart: knop **XML voor Reeleezee** (`/facturatie/:id/reeleezeexml`,
  bestand `Factuur_<nummer>.xml`) naast **E-factuur (UBL)**.
- XML-export per periode: keuze "Voor Reeleezee" (standaard) of "E-factuur UBL 2.1".
- Straat en huisnummer apart (straatEnNummer), adres op één regel gesplitst.
- KvK van de klant is niet meer verplicht bij definitief maken (alleen de
  e-factuur heeft hem nodig; daarvoor staat een melding bij de factuur).
- Btw-codes 21% (H, "NL, Hoog Tarief") komen uit de Reeleezee-export; 9%, 0%,
  verlegd en vrijgesteld zijn afgeleid en nog niet in Reeleezee getest.

## XML (UBL) volledig volgens SI-UBL 2.0 (V59)

- Getoetst met de officiële validatie (UBL 2.1-schema, EN16931 en SI-UBL 2.0 /
  NLCIUS van peppolautoriteit-nl): factuur, creditnota, korting, btw verlegd,
  0%, gemengde tarieven en buitenlandse klant geven geen fouten of waarschuwingen.
- Adres op één regel wordt in de XML gesplitst in straat, postcode en plaats;
  landcode altijd geldig (ook bij "Duitsland" e.d.); afgeraden velden
  (rekeningnaam, BIC, vrijstellingscode) weg.
- Nederlandse klant zonder KvK-nummer: de XML is dan ongeldig (BR-NL-10).
  Definitief maken vraagt er nu om; bij bestaande facturen staat een melding
  bij de XML-knop.
- De XML wordt bij downloaden, XML-export en doorsturen opnieuw opgebouwd, zodat
  later ingevulde klantgegevens (KvK) er ook in komen. Bedragen blijven gelijk.
- Let op: het importscherm voor verkoopfacturen in Reeleezee leest geen UBL
  (alleen Reeleezee Saldo Basic/Detail, Taxonomy en een Exact-csv). UBL is in
  Reeleezee voor inkoopfacturen.

## Kostenplaats: rit, klant of intern (V58)

- **Ritregistratie heet nu Urenregistratie** (menu, mobiele balk "Uren", titels).
- Uren starten begint met de keuze **Rit / Klant / Intern** (tabs, zonder JS):
  - Rit: de open ritten, zoals voorheen.
  - Klant: klant kiezen + omschrijving; uren worden gefactureerd (verzamel-
    factuur, omschrijving komt op de factuurregel).
  - Intern: alleen omschrijving; **niet facturabel** (factuur_status `intern`,
    valt buiten Vrijgeven, Facturatie en Weekoverzicht).
  - Bij klant en intern is de kilometerstand optioneel (ook bij stoppen).
- Kolommen `opdrachten.kostenplaats` en `opdrachten.omschrijving`; bestaande
  regels krijgen rit of klant op basis van rit_id / klant_id.
- Urenbeheer en Dag corrigeren: één keuzelijst "Kostenplaats" met de groepen
  Rit, Klant en Intern, plus omschrijving. "!" in de lijst = regels zonder kostenplaats.
- Kaartnummers: doorlopend 4 cijfers vanaf 1001, op volgorde van de week
  (bestaande kaarten worden eenmalig hernummerd). Lijst staat op week, nieuwste boven.

## Urenbeheer met uurkaarten (V57)

- Menu **Uren per chauffeur** heet nu **Urenbeheer** (ook het recht).
- Per medewerker per week een **uurkaart** met kaartnummer (vanaf V58
  doorlopend 4 cijfers, bijv. 1004), automatisch aangemaakt op maandag 00:00 (controle elk
  kwartier; ook achteraf voor weken waarin al gewerkt is). Tabel `uurkaarten`,
  code in `src/urenbeheer.js`.
- **/planner/uren**: lijst van alle uurkaarten (Kaartnr, Jaar, Maand, Week,
  Uren totaal, Init., Voornaam, Naam) met een filterregel onder de kop en
  onderaan aantal kaarten + totaal uren. "!" = regels zonder ritnummer.
- **Uurkaart**: blokken Urenkaart en Persoon, daaronder de urenregels uit de
  ritregistratie (Ritnr, Datum, Klant, Omschrijving, Uursoort, Tijd, Uren,
  Tarief factuur, Tarief kostprijs, Opmerking, Km, Ga naar rit). Het
  **ritnummer is per regel aan te passen** (niet als de regel of rit op een
  factuur staat); de ritten worden daarna opnieuw berekend. Vorige/volgende week.
- Dag corrigeren: het eindblok heet **Stopplaats** (Plaats, Tijd, Km-stand).

## Lopende dag verwijderen (V56)

- Ook een dag die nog loopt (bijv. per ongeluk gestart of vergeten te stoppen) heeft onderaan de knop **Dag verwijderen**, bij de chauffeur en bij Uren per chauffeur.
- Staat er nog een dag open van een eerdere datum, dan staat in de blauwe kop "Nog open sinds [datum]" in plaats van "Vandaag", en tellen de uren de dagen ertussen mee.

## Datum aankomst en datum vertrek (V55)

- In Dag corrigeren heeft elke stop **Datum aankomst** en **Datum vertrek** (dagregels.dag en dagregels.dag_vertrek). Beide vullen zich vanzelf in op basis van de volgorde van de tijden en zijn aan te passen. Pauzes over middernacht worden met die datums berekend en bij het splitsen over twee dagen verdeeld.

## Annuleren overal (V54)

- Elk formulier met een opslaan-knop (Opslaan, Wijzigingen opslaan, Toevoegen,
  Kosten/Document opslaan, Instellingen opslaan …) krijgt automatisch een knop
  **Annuleren** ernaast (public/app.js). In een uitklapblok (zoals Dag
  corrigeren): wijzigingen terugdraaien en dichtklappen. Op een aparte
  wijzigpagina (…/bewerken, …/nieuw): terug naar de vorige pagina. Elders:
  de pagina opnieuw laden zonder op te slaan. Uitzondering via
  `data-geen-annuleer` (bijv. de statuskeuze van een rit).

## Thuiskomst (V51; activiteit Thuiskomst uit V52 weer verwijderd in V53)

- Het einde van een rit in het verloop heet nu **Thuiskomst** (plaats, aankomsttijd en km-stand). Niet bij een dag die om 24:00 doorloopt naar de volgende dag. In Dag corrigeren heet het blok ook Thuiskomst (Plaats, Tijd thuis, Km-stand).

## Geen "Einde opdracht" meer (V50)

- In het verloop van een dag staat geen blok "Einde opdracht" meer; begin- en eindtijd en kilometers staan in de kopregel van de rit. In Dag corrigeren heten de blokken nu **Gestart** en **Gestopt**.

## Doorklik op de blauwe dagbalk (V49)

- De blauwe balk "Verder op …" / "00:00 · Vervolg van …" heeft een knop **Naar deze dag →** (route /dag/wissel, controleert zelf de rechten: eigen dag of recht Uren per chauffeur). Kantoor komt op Uren per chauffeur, een chauffeur op zijn eigen ritregistratie.

## Dag verwijderen (V48)

- Knop **Dag verwijderen** bovenaan elke dag (naast Terug), voor de chauffeur
  binnen zijn correctietermijn en voor kantoor bij Uren per chauffeur; niet als
  de dag op een factuur staat. Ritten worden daarna opnieuw berekend.
- De knop onderaan Dag corrigeren werkte niet als het formulier een
  validatiemelding had (bijv. een datum bij een stop); verwijderen slaat de
  controle nu over.

## Rit over middernacht wordt in dagen gesplitst (V47)

- Een afgerond deel dat over middernacht loopt, wordt automatisch gesplitst:
  op de eigen dag tot 24:00, en vanaf 00:00 een nieuw deel (zelfde rit en
  klant) op de volgende dag. Die dag wordt zo nodig aangemaakt. Stops na
  middernacht gaan mee; een stop die over middernacht loopt (bijv. pauze
  22:30–00:30) wordt in tweeën gesplitst. De km-stand om middernacht is de
  laatst bekende stand vóór middernacht.
- Gebeurt bij stoppen door de chauffeur, bij Dag corrigeren, bij Rijden
  stoppen door kantoor, en bij het opstarten van de app voor bestaande
  registraties (niet als de dag al op een factuur staat). Meerdere nachten
  achter elkaar worden ook gesplitst.
- Op de rit en de factuur verandert niets: de uren van beide dagen tellen samen.
  Op de rit staan beide dagen als aparte regels (17:00–24:00 en 00:00–03:00).
- In het verloop van de dag staat bij middernacht een blauwe balk: "Verder op
  maandag 21 december" aan het eind van de eerste dag, "00:00 · Vervolg van …"
  bovenaan de tweede dag, en "Middernacht · …" tussen stops van een rit die nog loopt.

## Uren per chauffeur (V46)

- Menu Relaties → Chauffeurs is weg (chauffeurs maak je aan bij Beheer →
  Gebruikers). Nieuw onder **Overzichten & financiën → Uren per chauffeur**
  (/planner/uren): lijst van chauffeurs met uren deze week, laatste dag en
  "rijdt nu", plus een keuzelijst. Op de urenpagina en een dag staat bovenaan
  "Uren van [naam]" met de keuzelijst om te wisselen.
- Op een rit gaan de datum en de chauffeursnaam bij Registratie naar deze
  pagina (ook bij je eigen dag als je het recht Uren per chauffeur hebt).
- Recht "chauffeurs" heet nu "Uren per chauffeur" en staat onder Overzichten & financiën.

## Datum per stop, + bij kosten (V45)

- Elke stop en het einde van een rit hebben een **datum** (dagregels.dag en
  opdrachten.eind_dag: 0 = werkdag, 1 = dag erna …). In het overzicht staat
  bij een latere dag bijv. "Aankomst 01:00 (wo 9 dec)". In Dag corrigeren
  staat per stop en bij het einde een keuze **Datum** (begindag t/m +2
  dagen). Die volgt vanzelf uit de volgorde van de tijden; pas je hem zelf
  aan, dan blijft hij staan. Gaat de tijdlijn terug in de tijd, dan meldt het
  formulier dat. Diensttijd wordt met deze datums berekend (ook > 24 uur).
- Oude registraties zonder datum per stop: de datum volgt uit de volgorde.
- **+**-knop in de kop van Kosten: opent meteen het boekformulier.

## Kosten ingeklapt (V44)

- De kaart **Kosten** op een rit staat standaard ingeklapt (kop met aantal posten en totaal); klik om te openen. Na het boeken van kosten staat hij open.

## Dag corrigeren over middernacht (V43)

- In **Dag corrigeren** staat bij het einde van elke rit/opdracht **Eind op:
  Zelfde dag / Volgende dag**. Ligt de eindtijd vóór de begintijd, dan springt
  het vanzelf op Volgende dag; kies je toch Zelfde dag, dan meldt het formulier
  dat. In het overzicht staat "(+1 dag)" achter de eindtijd.
- De **datum** van de dag (de dag waarop begonnen is) is nu ook aan te passen
  in Dag corrigeren (chauffeur binnen zijn correctietermijn, kantoor altijd;
  niet in de toekomst).

## Rijtijden, rit vastzetten, status wijzigen (V42)

- **Rijtijdmeldingen** (EU 561/2006), als pushmelding én bovenaan Mijn dag /
  Ritregistratie: na 4 uur zonder pauze ("over een half uur pauze"), na 4,5 uur
  ("neem nu 45 minuten pauze"), bij 9 uur gewerkt (zonder pauzes) en bij 13 uur
  sinds de start van de dag. Als pauze telt een stop met "pauze" of "rust"
  (≥ 45 min, of 15 + 30 min) en de tijd tussen twee delen. Elke push één keer
  (pauze: één keer per rijblok). De server controleert elke 2 minuten
  (src/rijtijden.js). Niets wordt geblokkeerd.
- **Rit onderweg = van die chauffeur**: bij starten wordt de chauffeur aan de
  rit gekoppeld. Zolang de rit niet is afgerond kan een andere chauffeur hem
  niet kiezen (kantoor ziet hem in de keuze met "onderweg met …", uitgegrijsd).
  Overnemen: op de ritpagina **Vrijgeven voor andere chauffeur**.
- **Nooit op twee ritten tegelijk**: heeft een chauffeur ergens nog een open
  deel (ook van een eerdere dag), dan kan hij geen andere rit starten en ziet
  hij die open rit in zijn ritregistratie om te stoppen.
- **Status wijzigen bovenaan de ritpagina** (directie/planning): Nieuw,
  Onderweg, Afgerond, Geannuleerd. Niet als de rit op een factuur staat; niet
  naar afgerond zolang er gereden wordt. Terug naar Nieuw/Onderweg haalt de rit
  ook van de facturatie.

## Nachtritten en één chauffeur per rit (V41)

- **Rit over middernacht**: tijdens de nacht telde de lopende dag van gisteren
  dubbel mee (als "vandaag" én in de historie), bijv. 18 i.p.v. 9 uur deze
  week. Opgelost op het chauffeursdashboard, in de ritregistratie en bij
  kantoor (uren per chauffeur). De berekening zelf (17:00–03:00 = 10 uur) was goed.
- **Eén chauffeur tegelijk op een rit**: rijdt er al iemand op een rit, dan
  kan een andere chauffeur hem niet starten (in de ritkeuze staat
  "… rijdt nu", de rit is niet te kiezen; de server weigert het ook).
- **Rit afronden** met "klaar" rondt de rit alleen af als niemand anders er
  nog op rijdt. Klaarzetten voor facturatie kan pas als niemand er meer op rijdt.
- **Rit al afgerond/gefactureerd maar staat nog op rijden** (van vóór deze
  versie): op de ritpagina staat een melding met **Rijden stoppen** (eindtijd
  + kilometerstand) voor directie.

## XML van verkoopfacturen (V40)

- Elke definitieve factuur heeft een XML-bestand (UBL 2.1, SI-UBL 2.0/NLCIUS, met de PDF erin). Knop **XML (UBL)** bovenaan de factuur downloadt het.
- Nieuw: **Definitief maken zonder versturen** op een concept (als er geen goedkeurders zijn): nummer, PDF en XML worden gemaakt zonder te mailen; versturen kan daarna alsnog.
- Nieuw: **XML exporteren** op de facturatiepagina: alle definitieve facturen in een periode als XML in één zip, om in Reeleezee in te lezen.

## Aanhef altijd zichtbaar (V39)

- Op de factuur (voorbeeld én echt) staan de aanheffen altijd, ook als het veld leeg is: rechtsboven E:, T:, W:, KvK:, IBAN:, BIC: en Btw-nr.:, en rechts **Uw referentie:**. De rode plaatshouders uit V38 zijn vervallen. In de betaalzin staat "…" zolang er geen IBAN is.

## Voorbeeldfactuur toont alles (V38)

- Het voorbeeld van een conceptfactuur laat de volledige opbouw zien. Wat nog niet is ingevuld staat er in rood tussen haken op de plek waar het komt: bedrijfsadres, KvK, IBAN en btw-nummer rechtsboven, **Uw referentie** (vet, rechts) en de betaalzin met IBAN.
- Facturatie → Instellingen: een ongeldig btw-nummer houdt de rest niet meer tegen; alle andere gegevens worden opgeslagen en alleen het btw-nummer wordt gemeld.

## Adres in één regel (V37)

- Staat het adres van een klant (of van het eigen bedrijf) in één regel, zoals Google het geeft ("De Vlasman 6, 6669 ND Dodewaard"), en zijn postcode en plaats leeg, dan haalt de app die eruit. De controle vóór versturen meldt dan niet meer ten onrechte dat het adres ontbreekt, en op de factuur staan straat en postcode + plaats op aparte regels. Bij opslaan van een relatie worden de velden meteen goed gevuld.

## T.a.v. Crediteurenadministratie (V36)

- Onder het factuuradres staat altijd "T.a.v. Crediteurenadministratie" (DE: z. Hd. Kreditorenbuchhaltung, EN: Attn. Accounts Payable, FR: À l'att. de Service comptabilité fournisseurs). Het veld T.a.v. bij relaties is daarom weg.

## Factuur-PDF bijgewerkt (V35)

- Vervaldatum staat bij de factuurgegevens (onder Factuurdatum).
- Hele aantallen zonder decimalen (1 rit i.p.v. 1,00).
- Dubbele plaatsnaam uit Google ("Dodewaard, Dodewaard") wordt op de factuur één keer getoond.
- Bedrijfsgegevens rechtsboven, betaaltekst met IBAN en de voettekst komen uit
  Facturatie → Instellingen; zolang die leeg zijn staat alleen de naam erop.

## Voorbeeldfactuur zonder "concept" (V34)

- **Voorbeeld-PDF** van een conceptfactuur is nu precies de factuur zoals hij verstuurd wordt: geen "concept" meer, met het factuurnummer dat hij krijgt (als er intussen geen andere factuur wordt verstuurd), datum van vandaag en vervaldatum.
- Knop **Al gefactureerd** (zie V33) zit in deze versie zeker mee.

## Facturatie overzichtelijker, Financieel weg (V33)

- **Klaar om te factureren** toont per klant elke factuur die er komt: elke
  rit (en elke groupage-zending) een eigen regel met datum, traject, soort
  prijs, uw referentie, de documenten (CMR, pakbon …) en het bedrag, met een
  eigen knop **Factuur maken**. Onder **Factuurregels** zie je precies wat
  er op de factuur komt. Dagen die zonder rit zijn geregistreerd gaan per
  klant samen op één **Verzamelfactuur** (met per dag chauffeur, traject,
  uren, km en tariefafspraak). "Alle n facturen maken" blijft per klant.
- **Al gefactureerd**: is een rit, zending, losse dag of de hele
  verzamelfactuur al buiten de app om gefactureerd, dan haal je hem met deze
  knop van de lijst zonder factuur te maken. Terugzetten: bij een rit op de
  ritpagina (**Markering gefactureerd terugzetten**), bij losse dagen in het
  weekoverzicht (**Markering terugzetten**).
- **Weekoverzicht**: de knop "Markeer gefactureerd" is weg (factureren gaat
  via Facturatie). In de kolom Facturatie staat nu per opdrachtgever hoeveel
  dagen op een factuur staan, klaar staan, nog niet klaargezet zijn of
  buiten de app om als gefactureerd gemarkeerd zijn. Dat laatste kun je met
  **Markering terugzetten** ongedaan maken; die dagen komen dan weer bij
  Klaar om te factureren. Dagen op een rit krijgen hun bedrag nu van de rit
  (vast bedrag naar rato van de uren, regie volgens het tarief van de rit).
- **Prijscalculator** staat nu onder Planning (recht: module Planning).
- **Financieel overzicht** verwijderd uit het menu; /planner/financieel
  stuurt door naar Ritten → Afgerond. Het dashboard telt ritten niet meer
  dubbel.

## Viewers (V32)

Zoals in WorkPortal opent een bestand in de app zelf, in een viewer met
dezelfde bovenbalk: **Terug**, de titel en **Downloaden**. Alles is
alleen-lezen en gaat via een eigen route, dus inloggen en rechten gelden
altijd. Er wordt niets van internet geladen.

| Viewer | Route | Bestanden | Waar getekend | Techniek |
|---|---|---|---|---|
| PDF | `/pdf` | .pdf | Browser | PDF.js 4.10.38 (`public/pdfjs/`) |
| Excel | `/excel` | .xlsx, .xlsm, .xltx, .csv | Server → HTML | eigen code (`src/xlsview.js`) |
| Word | `/word` | .docx | Server → HTML | eigen code (`src/docview.js`) |
| E-mail | `/mail` | .eml | Server → HTML + afgeschermd iframe | eigen code (`src/emlview.js`) |
| Afbeelding | `/afbeelding` | jpg, png, gif, webp, bmp | Browser | eenvoudige pagina, klik = zoom |

- **PDF**: elke pagina op een eigen canvas, passend in de breedte (max.
  1100 px) en scherp op retina. Ook op iPhone/iPad alle pagina's. + en −
  zoomen van 0,5× tot 3×; bij draaien wordt opnieuw getekend. Linksonder het
  aantal pagina's. Afdrukken en Openen in nieuw venster in de balk. Lukt het
  niet: "De PDF kan hier niet getoond worden" met een knop om hem zelf te openen.
- **Factuurkaart**: op de pc staat de factuur-PDF als iframe op de
  factuurpagina (de PDF-weergave van de browser, `#view=FitH`); op de
  telefoon staat daar de knop **Factuur bekijken**.
- **Excel/CSV**: per tabblad een tabel met tabs bovenaan; kolombreedtes,
  samengevoegde cellen, vet/cursief, kleuren en getalnotatie blijven
  behouden, bedragen en datums in Nederlandse notatie. Je ziet de waarden
  zoals Excel ze het laatst heeft berekend. Max. 2000 rijen × 80 kolommen.
- **Word**: koppen, opmaak, opsommingen en nummering, tabellen (ook
  samengevoegd en gearceerd), afbeeldingen (ook in tekstvakken), links, kop-
  en voettekst, voetnoten en pagina-einden. Max. 20 MB per bestand en
  250 MB uitgepakt (tegen zip-bommen); DOCTYPE/entiteiten worden genegeerd.
- **E-mail**: kopregels, tekst en bijlagen. Een HTML-mail staat in een
  iframe met sandbox en eigen CSP: geen scripts, geen externe plaatjes (dus
  geen leesbevestiging). Ingesloten afbeeldingen (cid:) gaan mee als
  data-URL (max. 4 MB). Bijlagen openen in de juiste viewer (PDF, foto,
  Excel, Word, mail); de rest als download.
- **Ritdocumenten**: naast foto's en PDF kun je nu ook Excel (xlsx/csv),
  Word (docx) en e-mail (eml) aan een rit toevoegen. Het type wordt aan de
  inhoud gecontroleerd. Een geüploade PDF toont het juiste aantal pagina's.
- **Links**: een klik op een bestand opent de viewer; Ctrl-klik, Cmd-klik of
  de middelste muisknop opent het bestand zelf in een nieuw tabblad. Een
  link met `download=1` downloadt altijd.
- **Beveiliging**: `src` moet een eigen pad zijn (geen externe of
  `//`-adressen); `terug` idem. Inline alleen als de inhoud bij het type
  past (een PDF moet met `%PDF` beginnen), anders download. PDF's krijgen
  geen CSP (de PDF-weergave van de browser weigert die) en
  `X-Frame-Options: SAMEORIGIN`; al het andere dat inline wordt getoond
  een strenge sandbox. Pagina's mogen alleen eigen bestanden in een iframe
  tonen (`frame-src 'self'`).
- Een 3D-viewer zit er bewust niet in (geen 3D-tekeningen in Transport Manager).

## www / zonder www (V31)

Is de homepage onbereikbaar of hoort het certificaat alleen bij de naam
met of zonder "www.", dan probeert de app automatisch de andere variant.

## Leesbare foutmelding website (V30)

"fetch failed" is vervangen door de echte reden (geen antwoord, verbinding
geweigerd, certificaat, …). Let op: websites die op dezelfde server draaien
als de app (bijv. devreugd-pt.nl achter dezelfde Nginx Proxy Manager) zijn
vanuit de container vaak niet bereikbaar via het openbare adres (router zonder
NAT-loopback); voor andere bedrijven werkt het wel.

## Website doorzoeken verbeterd (V29)

Pagina's tot 3 MB (de footer met KvK/btw staat onderaan grote pagina's),
browser-achtige aanvraag (sommige sites weigeren anders), max. 8 pagina's,
verborgen e-mailadressen (Cloudflare "email protection", "info [at] …")
worden herkend. Vindt de app niets, dan staat in de melding welke pagina's zijn
doorzocht en welke foutcode de website gaf; ook in de containerlog
(`[website] niets gevonden op …`).

## KvK, btw en e-mail via Google (V28)

De knop heet nu **KvK, btw en e-mail ophalen**. Eerst wordt de website
doorzocht (gratis, ook naar het algemene e-mailadres: info@/contact@ van het
eigen domein krijgt voorrang). Wat daar ontbreekt, wordt aan Google gevraagd
via **Gemini met Google Search** ("wat is het KvK- en btw-nummer van …").
Het antwoord wordt gecontroleerd (KvK = 8 cijfers, btw-patroon + EU/VIES) en
de bronnen worden getoond. De statutaire naam wordt gemeld, niet overgenomen.

Instellen: Google AI Studio (aistudio.google.com) → API-sleutel maken in
hetzelfde Google Cloud-project (met betaalaccount; zoeken via Google werkt
niet in de gratis laag). In Portainer `GEMINI_API_KEY` zetten (optioneel
`GEMINI_MODEL`, standaard `gemini-flash-latest`). Beheer → Instellingen toont
of het actief is.

## Knop "KvK- en btw-nummer ophalen" (V27)

Op de relatiepagina en in het venster Nieuwe relatie staat naast KvK/btw een
knop die op de website van het bedrijf zoekt (veld **Website**, nieuw; leeg →
eerst via Google op naam + plaats). Lege velden worden ingevuld; staat er al
een ander nummer, dan wordt dat gemeld maar niet overschreven.

## KvK- en btw-nummer van de website (V26)

Kies je bij een relatie een bedrijf uit Google Maps, dan zoekt de app op de
website van dat bedrijf (homepage + contact/over ons/voorwaarden/impressum,
max. 6 pagina's) naar het KvK- en btw-nummer en vult die in als de velden nog
leeg zijn. Een gevonden btw-nummer wordt gratis gecontroleerd bij de EU
(VIES). Alleen de nummers gaan naar de browser. Beveiligd tegen misbruik: alleen
openbare websites (geen interne adressen), http/https op poort 80/443,
redirects opnieuw gecontroleerd, max. 600 kB en 6 s per pagina
(`/adres/website`, `src/adres.js`).

## Adres zoeken (V25)

- Op de relatiepagina en in het pop-upvenster "Nieuwe relatie" staat een
  zoekveld: typ een bedrijfsnaam of adres, klik een suggestie aan en adres,
  postcode, plaats, land (en telefoon/naam als die leeg zijn) worden ingevuld.
- Ook de laad- en losadressen (Van/Naar bij een rit, Laad-/Losadres bij een
  zending) zoeken mee; de keuze komt als één regel in het veld.
- Bron: **Google Maps** (Places API New) als `GOOGLE_MAPS_API_KEY` is
  ingesteld, anders OpenRouteService (`ORS_API_KEY`). De sleutel blijft op de
  server (`src/adres.js`, routes `/adres/zoek` en `/adres/details`).
- Google-sleutel: Google Cloud Console → project → "Places API (New)"
  inschakelen → Inloggegevens → API-sleutel maken → beperken tot Places API
  (New). Zet hem in Portainer als `GOOGLE_MAPS_API_KEY` en doe Update the stack.
- Beheer → Instellingen toont welke bron actief is.

## Relaties (V24)

- Relatiepagina: **Bedrijfsgegevens** en **Factuurgegevens** (één formulier),
  daarna **Contactpersonen** (naam, functie, telefoon, e-mail; tabel
  `klant_contactpersonen`) en **Overige instellingen** (tariefafspraken).
- Overal waar je een klant kiest (rit, zending) staat een **+**-knop: die opent
  een pop-upvenster om een nieuwe relatie aan te maken met de belangrijkste
  bedrijfsgegevens (naam, adres, postcode, plaats, land, taal, telefoon,
  e-mail, btw- en KvK-nummer). De btw-regeling wordt afgeleid uit land en
  btw-nummer. Ook "+ Nieuwe relatie" op de klantenlijst gebruikt dit venster.

## Formulier Nieuwe rit (V23)

Eerst kies je de soort rit (Vast bedrag, Regie, Groupage), daarna verschijnen
alleen de velden die bij die soort horen: 2. Gegevens, 3. Prijs (of bij
groupage 3. Zendingen).

## Groupage (V22)

- Derde prijssoort bij een nieuwe rit: **Groupage**. De rit zelf heeft geen
  klant; op de ritpagina voeg je **zendingen** toe (klant, referentie,
  laadadres, losadres, omschrijving, pallets, vaste prijs). Meerdere zendingen
  van dezelfde klant mag.
- Uren, km, stops en kosten worden één keer op de rit geregistreerd.
  Nacalculatie = alle zendingprijzen samen − kosten van de rit − eigen kosten.
- Documenten (CMR, pakbon, douane) kunnen per zending worden gescand.
- Klaarzetten zet alle zendingen klaar; "Factuur maken" maakt per zending een
  eigen factuur aan de eigen klant (referentie van de zending bovenaan,
  laad-/losadres in de regel). Tabel `rit_zendingen`; factuurregels
  `bron_type = 'zending'` (de tabel factuurregels wordt eenmalig omgebouwd).

## Rit starten: nieuw of bestaand, kwartieren (V21)

- Ritregistratie toont twee keuzes: **Nieuwe rit aanmaken** (directie; na
  aanmaken direct naar het startformulier met die rit gekozen) en **Bestaande
  rit kiezen**.
- Directie ziet alle open ritten, ook die op naam van een andere chauffeur.
  Open ritten uit de oude planning (vóór V14) staan er ook bij en worden bij
  het starten een geregistreerde rit (vast bedrag).
- Chauffeur en voertuig zijn uit het formulier Nieuwe rit gehaald.
- Uren op ritten (regie, nacalculatie) worden per gereden dag afgerond op het
  dichtstbijzijnde kwartier.

## Klaarzetten voor facturatie alleen bij de rit (V20)

"Vrijgeven voor facturatie" is geen los menu-onderdeel meer (ook geen tab
in Facturatie). Een afgeronde rit zet je klaar met de knop **Klaarzetten voor
facturatie** op de ritpagina of in Ritten → Afgerond. De oude pagina
/facturatie/vrijgeven bestaat nog voor uren en ritten van vóór V14, maar staat
nergens meer in het menu.

## Meldingen & schade verwijderd (V19)

"Meldingen & schade" (chauffeur) en "Incidenten" (wagenpark) zijn uit het
menu en de onderbalk gehaald; oude links sturen door naar het dashboard of het
wagenpark. Eerder gemelde incidenten blijven in de database bewaard.

## Factuur per rit, opmaak en talen (vanaf V16)

- Elke geregistreerde rit krijgt een eigen factuur ("Factuur maken" op de
  ritpagina, of bij Klaar om te factureren: "n facturen maken"). Oude
  geplande ritten en losse uren gaan nog samen op één verzamelfactuur.
- Referentie van de klant (bij de rit) staat vetgedrukt rechts naast de factuurgegevens
  ("Uw referentie"); onze referentie = ritnummer.
- Laad- en losadres van de rit staan in de factuurregel zelf (vanaf V17).
- Opmaak gelijk aan de facturen van De Vreugd Productietechniek: logo links,
  bedrijfsgegevens rechts, factuuradres, factuurgegevens,
  tabel Pos./Aantal/Eenheid/Omschrijving/Prijs per eenheid/Subtotaal,
  totalen, betaaltekst, voettekst (naam, optionele slogan en voorwaarden in
  Facturatie → Instellingen).
- Talen: Nederlands, Duits, Engels, Frans. Instellen per klant (Klanten →
  factuurgegevens → Taal van facturen); de factuur neemt bij het maken de taal
  van de klant over en kan op de conceptfactuur nog worden gewijzigd. De
  regelteksten worden gemaakt in de taal van de klant op het moment van
  maken. De mail aan de klant gaat in dezelfde taal (NL-tekst uit de
  instellingen, DE/EN/FR vast in `src/talen.js`).

## Ritregistratie (vanaf V14)

Ritten worden niet meer vooraf gepland (menu "Ritten" onder Planning en
"Ritopdrachten" zijn weg). Urenregistratie heet nu **Ritregistratie**.

1. **Nieuwe rit** (alleen met recht *Ritten aanmaken*, standaard Directie):
   klant, omschrijving, van/naar, referentie klant, en **vast bedrag** of
   **regie** met een van vier prijssoorten (vanaf V19): **per uur**, **per uur
   + km**, **per km** of **per pallet**. Een leeg tarief wordt aangevuld uit de
   tariefafspraak van de klant. Het aantal pallets kan bij het aanmaken, op de
   ritpagina of door de chauffeur bij "Rit afronden" worden ingevuld. Er komt
   direct een ritnummer.
2. **Rijden**: de chauffeur kiest in Ritregistratie een open rit (nieuw of
   "verder"), vult beginplaats en km in en meldt per stop aankomst/vertrek.
   *Stoppen voor vandaag* laat de rit open (volgende dag verder, ook door een
   andere chauffeur); *Rit afronden* sluit hem af. De dag wordt automatisch
   afgesloten als er niets meer open staat.
3. **Documenten**: op de ritpagina CMR, pakbon, douane of overig
   fotograferen; alle pagina's worden samen één PDF (`/data/uploads/ritten`).
4. **Kosten**: tol, veerboot, overnachting, parkeren, diesel enz. met foto
   van de bon. Alleen voor de nacalculatie, komen niet op de factuur.
5. **Afronden en klaarzetten voor facturatie** op de ritpagina (of via
   Vrijgeven). Factuurregels: vast = één regel; regie per uur / per km / per
   uur + km = per gereden dag uren en/of km × tarief; regie per pallet = één
   regel aantal pallets × prijs per pallet.

Technisch: `src/ritten.js` (routes /rit…, PDF van foto's), tabellen
`rit_documenten` en `rit_kosten`, kolommen `ritten.soort/prijs_type/uurtarief/
km_tarief/referentie`, `opdrachten.rit_id` (de geregistreerde delen van een
rit). Recht `ritbeheer` in Beheer → Rechten.

## Facturatie (vanaf V12)

De app maakt de complete verkoopfactuur: nummer, PDF in de huisstijl en een
UBL-bestand (SI-UBL 2.0 / NLCIUS). Reeleezee blijft de boekhouding: elke
verstuurde factuur gaat apart naar de verkoopfactuur-inbox van Reeleezee,
waar de boekhouder hem boekt (net als bij SnelStart).

1. **Vrijgeven** (menu Planning → *Vrijgeven voor facturatie*, of
   Facturatie → Vrijgeven): afgeronde ritten en uren (opdrachten van een
   werkdag) aanvinken. Mag met Bewerken op Planning óf Facturatie.
2. **Factuur maken** (Facturatie → *Klaar om te factureren*): per klant
   wordt alles wat vrijgegeven is een conceptfactuur. Ritten gaan met hun
   klantprijs mee, uren volgens de tariefafspraak (per uur, per km, uur+km,
   vast, per pallet; tol als aparte regel). Regels aanpassen, toevoegen of
   wissen (de rit/uren gaan dan terug naar Vrijgeven). Ook een *losse
   factuur* zonder ritten kan.
3. **Goedkeuren** (instelbaar in Facturatie → Instellingen): staan er
   goedkeurders, dan gaat een factuur pas weg als iedereen hem heeft
   goedgekeurd (melding in de app). Niemand ingesteld = direct versturen.
4. **Versturen**: nummer (jaar + volgnummer, bijv. 20260001), PDF en UBL
   worden gemaakt en bewaard (/data/facturen/<jaar>/) en vanaf het ingestelde
   postvak (administratie@devreugd-dt.nl) naar het factuur-e-mailadres van de
   klant gestuurd, met de vaste CC. Daarna apart naar de Reeleezee-inbox.
   Mislukt het mailen, dan blijft de factuur "Niet verstuurd" met de knop
   *Opnieuw versturen* (het nummer blijft hetzelfde).
5. **Betaald / crediteren**: betaling afvinken; *Crediteren* maakt een
   conceptcreditfactuur (negatieve regels, aan te passen voor een
   gedeeltelijke credit) en geeft desgewenst de ritten en uren weer vrij.

Wat op een factuur staat (ook een concept), is vergrendeld: ritten en
werkdagen kunnen dan niet meer worden gewijzigd of verwijderd, ook niet door
de chauffeur. Klanten met facturen kunnen niet worden verwijderd.

**Klantgegevens voor facturen**: Relaties → Klanten → klant openen →
*Factuurgegevens* (adres, postcode, plaats, land, t.a.v., factuur-e-mail —
meerdere met ; —, KvK, btw-nummer, betaaltermijn, btw-regeling: Nederland,
btw verlegd of buiten de EU 0%).

**Grootboek** (Facturatie → Grootboek): standaard transportindeling
(8000 omzet vervoer, 8010 buitenland/verlegd, 8020 uren, 8030 doorbelaste
tol, 8040 wachttijd; kosten 7000 charters, 7010 diesel, 7015 AdBlue,
7020 tol, 4500 onderhoud wagenpark, 4510 banden, …). Pas de nummers aan
zodat ze gelijk zijn aan het rekeningschema in Reeleezee.

**Instellingen** (Facturatie → Instellingen, recht Beheer op Facturatie):
bedrijfsgegevens (KvK, btw, IBAN — verplicht voor versturen), afzender,
vaste CC, Reeleezee-inbox, mailteksten, goedkeurders en eventueel het
eerstvolgende factuurnummer (om aan te sluiten op een bestaande reeks).

**Rechten**: nieuwe module *Facturatie* — standaard Beheer voor Directie en
Administratie, Geen voor Planning en Chauffeur.

**Microsoft 365**: de app verstuurt facturen namens het postvak
administratie@devreugd-dt.nl. Dat postvak moet bestaan; de app-registratie
heeft al Mail.Send (toepassingsmachtiging), wat versturen namens elk postvak
toestaat, tenzij jullie een *application access policy* hebben ingesteld —
voeg het postvak daar dan aan toe.

## Beveiliging (vanaf V11)

Na een volledige beveiligingscontrole (oktober 2026) is het volgende ingericht:

- **Inloggen:** e-mailcode + pincode per apparaat; per netwerk maximaal 10
  code-aanvragen, 20 code-pogingen en 30 pincode-pogingen per kwartier; per
  account maximaal 15 foute codes per dag; na 5 foute pincodes is het apparaat
  geblokkeerd (opnieuw e-mailcode nodig). Blokkades staan in het logboek.
  Doorsturen na het inloggen kan alleen naar een pagina binnen de app.
- **Browser:** strenge Content-Security-Policy (alleen scripts van de app zelf,
  geen inline script), HSTS, niet in een frame te tonen, Permissions-Policy.
  Pagina's en JSON worden niet gecachet.
- **Formulieren:** elk schrijvend verzoek moet van de eigen site komen
  (Origin/Sec-Fetch-Site/Referer), anders 403. Alleen GET/HEAD/POST.
- **Invoer:** datums en tijden worden alleen in het juiste formaat opgeslagen
  (src/beveiliging.js), alle tekst wordt bij weergave ge-escaped; status van
  ritten alleen uit een vaste lijst; CSV-export beschermd tegen
  Excel-formules.
- **Rechten:** beheerdersaccounts kunnen alleen door een beheerder worden
  gewijzigd; niemand kan zichzelf rechten geven of een rol toekennen met meer
  rechten dan hij zelf heeft; rechten per rol, beveiligingsinstellingen,
  database terugzetten, OneDrive en bestanden ophalen: alleen beheerders.
  Het ADMIN_EMAIL-adres is gereserveerd. Bedrijfsdashboard en dagstaat vallen
  onder "Overzichten & financiën". Chauffeurs kunnen dagen die gefactureerd
  of ouder dan 14 dagen zijn niet meer zelf wijzigen; correcties worden gelogd.
- **Bestanden:** alleen foto's (JPG/PNG/WEBP/HEIC/GIF) en PDF, gecontroleerd op
  inhoud; alleen zichtbaar voor de eigenaar of wie Planning/Wagenpark/
  Chauffeurs mag zien; geserveerd in een sandbox (niet-foto's als download).
- **Back-ups:** terugzetten controleert eerst of de database heel is en echt
  een TransportManager-database is. Downloaden wordt gelogd.
- **Pushmeldingen:** alleen naar de echte pushdiensten van Google, Apple,
  Mozilla en Microsoft.
- **Docker:** container draait als gebruiker `node`, bestandssysteem
  alleen-lezen behalve /data, geen extra Linux-rechten, no-new-privileges,
  maximaal 200 processen; bij elke build de nieuwste Node 22-image en
  OS-beveiligingsupdates.

Zorg in Portainer dat **APP_URL** (https), **SECRET_KEY** (minimaal 40
willekeurige tekens) en de mail (GRAPH_*) zijn ingevuld — zonder mail staan
inlogcodes in het containerlog.

## Wat de app allemaal doet

**Planner (menu links, in groepen):**

- **Planning** — Dashboard, Ritten (met naam, starttijd, startplaats en
  een lijst stops: laden/lossen/overig, per stop een adres, tijdvenster en
  opmerking voor de chauffeur), Routes (met taken per route, kaart en
  automatische volgorde-optimalisatie).
- **Overzichten** — Weekoverzicht (factureerbaar bedrag per opdrachtgever
  per week, met Excel/CSV-export), Financieel (kostprijs/klantprijs/marge
  per rit), Prijscalculator (kostprijs en voorstel-klantprijs berekenen).
- **Wagenpark** — Voertuigen (met automatische waarschuwingen bij
  verlopende APK/onderhoud/verzekering), Incidenten (meldingen met foto).
- **Relaties** — Klanten (met meerdere tariefafspraken per klant),
  Tarieven, Chauffeurs.

Daarnaast onder **Beheer**: Back-ups (handmatig een back-up maken,
downloaden, en optioneel automatisch wegschrijven naar OneDrive — zie
verderop).

**Chauffeur (mobiel-vriendelijk):**

Na inloggen komt de chauffeur op een **beginscherm** met een persoonlijke,
humoristische begroeting in het Betuws (afhankelijk van het tijdstip en de
dag), de eigen status (aan het werk sinds hoe laat, of niet), de gewerkte
uren deze week, de eerstvolgende rit(ten) en ongelezen meldingen. Links
bovenin zit een uitklapbaar **☰ Menu** met vier onderdelen:

- **Dashboard** — het beginscherm hierboven.
- **Ritopdrachten** — de eigen route(s) met alle taken in volgorde,
  inclusief kaart. Een taak wordt bijgewerkt (onderweg/afgerond, met
  waarschuwing bij een gemist tijdvenster), met bij het afronden: CMR,
  pakbon en eventueel een foto (rechtstreeks met de camera of uit de
  galerij) en een digitale handtekening op het scherm.
- **Urenregistratie** — vervangt het papieren rittenformulier volledig.
  Met "Nieuwe dag beginnen" start de chauffeur de dag (beginstand km,
  eventueel een opdrachtgever). Eén dag kan uit meerdere **opdrachten**
  bestaan — bijv. 's ochtends klant A, 's middags klant B: onderweg voegt de
  chauffeur per stop een regel toe (plaats, activiteit, tijd aankomst/
  vertrek, km-stand) bij de lopende opdracht, sluit die opdracht af zodra
  hij van opdrachtgever wisselt ("Opdracht afsluiten" → eindstand km), en
  kan meteen daarna een volgende opdracht starten ("+ Opdracht toevoegen").
  Pas als alle opdrachten van de dag klaar zijn, sluit hij de hele dag af
  ("Dag afsluiten"), waarbij optioneel het brandstofverbruik (liters) kan
  worden ingevuld voor een km/liter-overzicht. Een vergeten dag kan altijd
  achteraf in één keer worden toegevoegd (met net zoveel opdrachten als
  nodig), en alle velden — van zowel chauffeur als planner ingevoerd —
  blijven achteraf corrigeerbaar (geen audit-trail, dat hoefde niet). De
  chauffeur ziet de eigen historie van de laatste 2 weken; de planner ziet
  bij elke chauffeur ("Chauffeurs" → "Uren") de volledige historie én kan
  daar (in tegenstelling tot de chauffeur) ook per opdracht de
  tariefafspraak instellen — chauffeurs zien nooit tarieven of prijzen. Het
  weekoverzicht (Excel/CSV-export) groepeert per opdrachtgever en
  tariefafspraak, met daaronder alle losse dagen (datum, chauffeur, uren,
  km) die in dat bedrag meetellen.
- **Meldingen** — hier meldt de chauffeur een incident of schade (met foto),
  los van de ritopdrachten, en ziet hij de eigen eerder gemelde incidenten.

**Pushmeldingen in plaats van een opstapelende lijst**: zodra een route
nieuw wordt toegewezen, gewijzigd, of van volgorde verandert, krijgt de
chauffeur een echte pushmelding op de telefoon (ook als de app niet open
staat). Een klik op de melding opent direct de betreffende route, waarna de
melding verdwijnt. Zie "Pushmeldingen instellen" hieronder om dit te
activeren.

**Automatisch, zonder dat iemand het hoeft te doen:**

- E-mail naar de klant zodra een rit op "onderweg" of "afgerond" wordt
  gezet (optioneel, zie "Klant-e-mails" hieronder).
- Dagelijkse back-up van de volledige database (en optioneel een kopie
  naar OneDrive, zie "Back-ups").
- Waarschuwingen op het voertuigen-overzicht bij een verlopende APK,
  onderhoudsbeurt of verzekering.

## Huisstijl aanpassen

Namen staan in `src/branding.js`, kleuren bovenaan `public/styles.css`,
logo's en iconen in `public/img/`.

## Prijsberekening (kostprijs & klantprijs)

Bij elke rit kun je automatisch een kostprijs en een voorstel-klantprijs
laten berekenen:

- **Voertuigen** → vul per voertuig een **kostprijs per km** in (dekt
  brandstof, onderhoud, bandenslijtage etc. in één bedrag per km).
- **Tarieven** → leg vaste **toltarieven** vast (bijv. per land of traject)
  en stel de **standaard marge** in die gebruikt wordt om een voorstel-
  klantprijs te berekenen (kostprijs + marge).
- Bij het aanmaken/bewerken van een rit: vink de van toepassing zijnde
  toltarieven aan, vul de kilometers in (of laat ze automatisch berekenen,
  zie hieronder), en de app toont meteen de geschatte kostprijs en een
  voorstel-klantprijs. De uiteindelijke klantprijs kun je altijd zelf
  aanpassen.
- **Financieel overzicht** en **Weekoverzicht** (in het menu) laten per
  periode zien wat de kostprijs, klantprijs en marge per rit/opdrachtgever
  was, met een totaalregel en Excel/CSV-export.
- Los van een rit kun je de **Prijscalculator** gebruiken om snel een
  losse prijsindicatie te maken zonder meteen een rit aan te maken.

### Automatische route-afstand, kaart en volgorde-optimalisatie (optioneel)

Standaard vul je de kilometers per rit zelf in — dat werkt prima. Wil je dat
de app de afstand automatisch berekent, een kaart van de route toont, en de
volgorde van taken optimaliseert? Dat kan via
[OpenRouteService](https://openrouteservice.org) (gratis):

1. Maak een gratis account aan op openrouteservice.org en vraag een
   API-sleutel aan ("Dashboard" → "Request a token").
2. Zet die sleutel als omgevingsvariabele **`ORS_API_KEY`** bij je
   Portainer-stack (Stacks → transportmanager-app → Environment variables →
   "Update the stack").
3. Klik in Portainer op "Update the stack" (herstart de app). Bij het inplannen van een rit verschijnt dan een werkende
   "Bereken automatisch"-knop, en op de routepagina verschijnt een kaart met
   alle taken plus een knop "Volgorde optimaliseren".

Zonder deze sleutel blijft alles gewoon werken — de knoppen tonen dan een
duidelijke melding en je vult/plant alles zelf.

## Klant-e-mails (optioneel)

Wil je dat de klant automatisch een e-mail krijgt zodra een rit "onderweg"
of "afgerond" wordt gezet? Dat gaat via dezelfde mailinstelling als de
inlogcodes (Microsoft 365: `GRAPH_*` + `MAIL_FROM`). Als alternatief kan
[Resend](https://resend.com):

1. Maak een gratis account aan op resend.com en vraag een API-sleutel aan.
2. Zet die sleutel als omgevingsvariabele **`RESEND_API_KEY`** bij je
   Portainer-stack `transportmanager-app`. Optioneel: **`RESEND_AFZENDER`** voor een eigen
   afzenderadres (anders wordt een standaard Resend-testadres gebruikt).
3. Klik in Portainer op "Update the stack" (herstart de app). Zorg dat er een e-mailadres bij de klant is ingevuld.

Zonder deze sleutel blijft alles gewoon werken — er wordt dan simpelweg
geen e-mail verstuurd.

## Back-ups

De app maakt automatisch elke 24 uur een back-up van de volledige database
(en houdt de 14 meest recente bij), en je kunt op elk moment handmatig een
back-up maken via "Back-ups" rechtsboven in de app. Elke back-up kun je
daar ook downloaden.

### Back-ups ook naar OneDrive (optioneel)

Voor extra zekerheid — bijvoorbeeld als de server of de app ooit uitvalt —
kunnen back-ups automatisch ook naar OneDrive worden geüpload. Dit vraagt
een eenmalige, gratis app-registratie bij Microsoft (geen technische kennis
nodig, geen client secret):

1. Ga naar `entra.microsoft.com` (of portal.azure.com) → "App-registraties"
   → "Nieuwe registratie".
2. Naam: bijv. "De Vreugd Transport Back-ups". Bij "Ondersteunde
   accounttypen" kies: "Accounts in elke organisatiemap en persoonlijke
   Microsoft-accounts".
3. Na aanmaken: ga naar "Verificatie" (Authentication) → zet "Sta openbare
   clientstromen toe" (Allow public client flows) op **Ja** → opslaan.
4. Ga naar "API-machtigingen" → voeg Microsoft Graph-machtiging
   `Files.ReadWrite` en `offline_access` toe (delegated).
5. Kopieer de "Toepassings-id (client)" van de overzichtspagina.
6. Zet in Portainer (stack `transportmanager-app`) de omgevingsvariabele
   **`ONEDRIVE_CLIENT_ID`** met die waarde, en klik "Update the stack".
7. Ga in de app naar "Back-ups" → klik op "Koppel OneDrive" → volg de
   code-instructies op het scherm (eenmalig, in een browser).

Zonder deze stappen blijft alles gewoon werken — lokale back-ups (en
downloaden) blijven altijd beschikbaar, ook zonder OneDrive.

## VAPID-sleutels en ORS_API_KEY overnemen

Neem beide over uit de oude omgeving (Railway → service → **Variables**):
`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, (`VAPID_CONTACT_EMAIL`) en
`ORS_API_KEY`. Zet ze in Portainer bij de stack `transportmanager-app` →
*Update the stack*. Controle: Beheer → Instellingen → Pushmeldingen en
Routeberekening staan op *Ingesteld*. De routeberekening gebruikt het
vrachtwagenprofiel van OpenRouteService (`driving-hgv`, heel Europa).

## Meldingen aanzetten (per apparaat)

Een browser vraagt alleen toestemming na een klik. Daarom (zoals WorkPortal):
**Mijn account → Meldingen aanzetten** en **Testmelding sturen**. Zolang de
meldingen op een apparaat uit staan, staat bovenaan de app een balk met de
knop *Meldingen aanzetten* (wegklikbaar). Werkt voor iedereen, niet alleen
chauffeurs. iPhone/iPad: eerst *Zet op beginscherm* en de app vanaf dat icoon
openen.

## Pushmeldingen instellen

Chauffeurs krijgen een echte pushmelding op hun telefoon zodra er een
nieuwe of gewijzigde route is (zie hierboven). Dit werkt via de open
webstandaard Web Push en kost niets, maar vraagt eenmalig een sleutelpaar
(VAPID-sleutels):

1. Genereer eenmalig een sleutelpaar (kan lokaal, met Node.js — er is geen
   account of website voor nodig):
   ```
   node src/push.js --genereer-sleutels
   ```
   Dit print twee regels met een publieke en een privésleutel.
2. Zet beide als omgevingsvariabelen in de Portainer-stack
   `transportmanager`: **`VAPID_PUBLIC_KEY`** en
   **`VAPID_PRIVATE_KEY`**, met de zojuist gegenereerde waarden.
3. Klik in Portainer op "Update the stack" (herstart de app).
4. Elke chauffeur die inlogt krijgt (eenmalig) een verzoek van de telefoon/
   browser om meldingen toe te staan — na akkoord ontvangt die chauffeur
   voortaan pushmeldingen.

**Op een iPhone**: pushmeldingen werken alleen als de app eerst via Safari
is "toegevoegd aan het beginscherm" (deel-knop → "Zet op beginscherm") en
vervolgens vanaf dat icoon wordt geopend — rechtstreeks in Safari werkt
Apple's pushondersteuning niet. Op Android werkt het gewoon vanuit de
browser, een toevoeging aan het beginscherm is daar niet nodig maar wel
prettig.

Zonder deze sleutels blijft de app gewoon volledig werken — er wordt dan
alleen geen pushmelding verstuurd (de melding staat dan alsnog klaar in de
app zelf, op het beginscherm en bij Ritopdrachten).

## Volgende mogelijke uitbreidingen

Deze versie dekt zo goed als de volledige dagelijkse praktijk: planning,
ritbeheer, routes met kaart en documentafhandeling, prijsberekening,
klantcommunicatie, voertuigbeheer, rapportages en back-ups. Wat nog niet
is meegenomen (bewust, op verzoek): een koppeling met een boekhoudpakket
zoals Exact of Reeleezee (nu werkt export naar Excel/CSV) en vignetten in
de prijscalculator. Beide kunnen als latere, losse uitbreiding worden
toegevoegd.

**Dieseltoeslag (openstaand, wacht op gegevens):** Huisman Transport heeft
een dieseltoeslag-regeling, maar om dit goed in de prijscalculator/facturatie
in te bouwen zijn ook de exacte rekenformules van de ándere klanten met een
dieseltoeslag-afspraak nodig (tarief, welke referentieprijs als basis, op
welk moment/welke dag die wordt afgelezen, de precieze formule, en het
beleid bij een negatieve toeslag). Zodra die gegevens er zijn, kan dit
gebouwd worden.

**Meerdaagse ritten (bewust niet aangepast):** een rit die middenin de nacht
over meerdere kalenderdagen loopt (bijv. vrijdag 03:30 tot zaterdag 13:00)
kan het beste als twee losse werkdagen worden ingevoerd, gesplitst rond
middernacht — de tijdregistratie rekent namelijk per kalenderdag. Dit is
op verzoek niet verder aangepast.

### Ritopdrachten met duidelijke, stap-voor-stap uitvoering (openstaand)

De chauffeur gaf duidelijke feedback (met voorbeeldfoto's van een andere
transportplanner-app) dat "Ritopdrachten" overzichtelijker en duidelijker
mag: een chauffeur wil tijdens het rijden in één oogopslag zien welke stop
nu aan de beurt is en wat daar te doen staat. Concreet, voor een latere
uitbreiding:

- Een genummerde stoplijst per rit (Start, Stop 1, Stop 2, ..., Eind) met
  per stop een duidelijk label van de activiteit (LADEN, LOSSEN, PAUZE,
  TANKEN, etc.) en een geschatte aankomsttijd (ETA).
- Eén druk op de knop om vanaf de huidige locatie naar de volgende stop te
  navigeren (rechtstreeks naar Google Maps/Apple Maps).
- Tabs "ACTIEF" / "GEPLAND" zodat de chauffeur meteen ziet welke rit nu
  loopt en welke nog moeten komen.
- Eén grote, duidelijke knop "Start met de rit" om een geplande rit te
  starten.

Dit is bewust losgekoppeld van de urenregistratie (die inmiddels wel al in
deze duidelijke, stap-voor-stap stijl is gebouwd) en wordt als los,
vervolg-onderwerp opgepakt.
