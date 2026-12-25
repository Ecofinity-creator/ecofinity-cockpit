# Ecofinity — Order & Project Cockpit

Cockpit voor Ecofinity's bestaande zeven Teamleader-projectfasen (Bij bestelling → ... →
Administratie afgewerkt). Teamleader blijft overal de *source of truth*; deze repo voegt
geen nieuwe of alternatieve fasenstructuur toe.

## Structuur

- **`frontend/ecofinity-cockpit.html`** — de cockpit zelf: dashboard, bestelwachtrij,
  planningswachtrij, kanban, doorlooptijd en fase-instellingen. Eén standalone HTML-bestand,
  gewoon te openen in een browser. Draait standaard in demo-modus (voorbeelddata) en kan via
  de instellingenpagina live gekoppeld worden aan de backend hieronder.
- **`backend/`** — de Node.js/Express-backend die de Teamleader-koppeling verzorgt (OAuth2,
  sync-engine, database, REST-API). Zie `backend/README.md` voor het volledige
  architectuuroverzicht en de opstartinstructies (mock-modus zonder Teamleader-account, of
  live met een echte marketplace-app + Postgres-database).

## Snel starten

```bash
cd backend
npm install
cp .env.example .env      # MOCK_MODE=true staat al standaard aan
node src/server.js
```

Open daarna `frontend/ecofinity-cockpit.html` in de browser, ga naar "Fase-instellingen" en
verbind met `http://localhost:4000`.

## De cockpit openen via GitHub (GitHub Pages)

Deze repo bevat `.github/workflows/publish-pages.yml`, die bij elke push naar `main`
automatisch `frontend/ecofinity-cockpit.html` publiceert als een echte, deelbare webpagina.

**Eénmalig in te stellen** (dit kan ik niet namens jou doen zonder toegang tot je
GitHub-account):
1. Ga in de repo naar **Settings → Pages**.
2. Zet bij **"Build and deployment" → Source** de waarde op **"GitHub Actions"**
   (niet "Deploy from a branch").
3. Push een wijziging naar `main` (of open het tabblad **Actions** en start de workflow
   "Publiceer cockpit op GitHub Pages" handmatig via **"Run workflow"**).

Na een paar minuten verschijnt de link bovenaan onder **Settings → Pages**, in het formaat:
```
https://<jouw-gebruikersnaam>.github.io/<jouw-repo>/
```
Elke volgende push die `frontend/ecofinity-cockpit.html` wijzigt, publiceert automatisch
een bijgewerkte versie op datzelfde adres.

## De Ecofinity-app (voor medewerkers, op de gsm)

Naast de cockpit is er een mobiele webapp (PWA) in `app/` — Herstellingen en Uitleningen,
met foto's en het scannen van het QR-label. Ze wordt door dezelfde workflow mee gepubliceerd op:
```
https://ecofinity-creator.github.io/ecofinity-cockpit/app/
```
- Aanmelden met hetzelfde account als de cockpit (zelfde backend, zelfde rollen).
- Installeren: link openen op de gsm → iPhone: Delen → "Zet op beginscherm"; Android: menu → "App installeren".
- Foto's worden op de gsm verkleind en in SharePoint bewaard onder `Werkplaats/Herstellingen/…`
  en `Werkplaats/Uitleningen/…`. Zonder netwerk wachten ze in de app en gaan ze later vanzelf door.
- Lokaal ontwikkelen: `cd app && npm install && npm run dev` (zet in de browser
  `localStorage.ecofinity_cockpit_api_base` op je backend-URL; die moet dan in `ALLOWED_ORIGINS` staan).
- Nieuwe functie toevoegen: zie `app/README.md`.

## De backend hosten (zodat de live-koppeling ook vanaf de gepubliceerde link werkt)

De gepubliceerde cockpit-pagina (hierboven) draait standaard in demo-modus, omdat ze vanaf
een andere plek in de wereld geen `localhost:4000` kan bereiken. Om de "Verbinden"-knop op
de instellingenpagina écht te laten werken, moet de backend ergens publiek bereikbaar
draaien. Deze repo bevat `render.yaml`, waarmee **Render.com** dat automatisch doet (gratis
laag, geen creditcard nodig).

**Optie A — Blueprint (automatisch, aanbevolen):**
1. Maak een account op [render.com](https://render.com) en meld je aan met je GitHub-account.
2. Ga naar [dashboard.render.com/select-repo?type=blueprint](https://dashboard.render.com/select-repo?type=blueprint)
   en kies deze repo (`ecofinity-cockpit`).
3. Render leest `render.yaml` automatisch uit en stelt de service voor. Klik **"Apply"**.
4. Wacht tot de eerste build/deploy klaar is (paar minuten) — de dashboard-pagina toont
   dan een publieke URL, in het formaat `https://ecofinity-cockpit-backend.onrender.com`.

**Optie B — Handmatig, als de Blueprint-knop niet beschikbaar is:**
1. Render-dashboard → **New +** → **Web Service** → kies deze repo.
2. **Root Directory**: `backend`
3. **Build Command**: `npm install`
4. **Start Command**: `node src/server.js`
5. **Instance Type**: Free
6. Onder **Environment**: voeg `MOCK_MODE` = `true` toe.
7. **Create Web Service**.

**Daarna, in de gepubliceerde cockpit:**
1. Open je GitHub Pages-link.
2. Ga naar **Fase-instellingen** → **Teamleader-koppeling**.
3. Vul de Render-URL in (bv. `https://ecofinity-cockpit-backend.onrender.com`) en klik
   **Verbinden**.

Let op: op de gratis laag van Render "slaapt" de service na ± 15 minuten zonder verkeer.
De eerste request daarna duurt 30–60 seconden (opstarttijd) — dat is normaal, geen fout.

Zodra jullie klaar zijn voor de échte Teamleader-koppeling (i.p.v. mock-data), zet dan in
Render's **Environment**-instellingen `MOCK_MODE=false` en vul de overige variabelen aan
zoals beschreven in `backend/README.md` (inclusief een Postgres-database — Render biedt
daar ook een gratis laag voor via **New + → PostgreSQL**).


## Tweestapsverificatie (MFA)

Twee manieren, naast elkaar:

1. **Aanmelden met Microsoft** (cockpit en app) — Microsoft dwingt de MFA af. Eenmalig instellen:
   - Entra-beheercentrum → App-registraties → **Ecofinity Cockpit** → **Verificatie** → *Platform toevoegen* → **Web** →
     redirect-URI `https://cockpit-api.ecofinity.eu/api/auth/microsoft/callback`.
   - **API-machtigingen** → *Microsoft Graph* → *Gedelegeerd*: `openid`, `profile`, `email` → beheerderstoestemming verlenen.
   - Zorg dat MFA in Entra afgedwongen wordt (standaardinstellingen voor beveiliging, of een beleid voor voorwaardelijke toegang voor alle gebruikers).
   - Render → Environment: `MS_LOGIN=on` (gebruikt dezelfde `MS_TENANT_ID` / `MS_CLIENT_ID` / `MS_CLIENT_SECRET`).
   - Een cockpitgebruiker wordt gekoppeld op zijn e-mailadres (daarna op zijn Microsoft-id). Een nieuwe gebruiker
     zonder wachtwoord kan zich enkel met Microsoft aanmelden.
2. **Wachtwoord + authenticator-code** (voor wie geen M365-account heeft, bv. in de app): Instellingen → Gebruikers →
   *Authenticator-app instellen*. Bij het koppelen krijg je 10 eenmalige herstelcodes.

**Verplicht maken:** Instellingen → Gebruikers → *Tweestapsverificatie verplicht voor iedereen* (enkel mogelijk als je zelf
met MFA aangemeld bent). Sessies zonder tweede stap stoppen dan meteen; wie nog geen app heeft, koppelt er een bij de
volgende aanmelding. Gsm kwijt: de beheerder klikt *App-koppeling resetten* bij die gebruiker.

## Mailbox meelezen voor de offerte-opvolging

De cockpit kan één mailbox meelezen (`MAIL_WATCH_MAILBOX`, bv. `steven@ecofinity.eu`). Elke ronde (5 min)
worden enkel de nieuwe mails in Postvak IN en Verzonden items bekeken. Is de afzender (inkomend) of een
ontvanger (verzonden) een klant met een open offerte, dan komt de mail bij alle open deals van die klant als
notitie in Teamleader en in de cockpit-opvolging (telt als "Bereikt"), en wordt de volgende opvolging
mail-datum + 5 dagen (enkel als dat later is). Andere mails worden niet bewaard. Automatische antwoorden
worden genegeerd. Mails van vóór de eerste ronde worden niet verwerkt.

**Leesrecht, beperkt tot één mailbox** (RBAC for Applications in Exchange Online). Voeg Mail.Read
**niet** toe bij de API-machtigingen van de app in Entra: dat zou alle mailboxen openzetten. In PowerShell:

```powershell
Install-Module ExchangeOnlineManagement   # eenmalig
Connect-ExchangeOnline
# AppId = toepassings-ID (client-ID); ObjectId = object-ID uit Entra > Bedrijfstoepassingen (NIET uit App-registraties)
New-ServicePrincipal -AppId <client-ID> -ObjectId <object-ID bedrijfstoepassing> -DisplayName "Ecofinity Cockpit"
New-ManagementScope -Name "Cockpit - mailbox Steven" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'steven@ecofinity.eu'"
New-ManagementRoleAssignment -App <client-ID> -Role "Application Mail.Read" -CustomResourceScope "Cockpit - mailbox Steven"
Test-ServicePrincipalAuthorization -Identity <client-ID> -Resource steven@ecofinity.eu   # InScope = True
Test-ServicePrincipalAuthorization -Identity <client-ID> -Resource isabel@ecofinity.eu   # InScope = False
```

Zet daarna in Render `MAIL_WATCH_MAILBOX=steven@ecofinity.eu`. De status staat in Instellingen → Klantmails.

## Bevestiging van de uitvoeringsdatum uit de infobox

Antwoorden op de mail "Voorstel uitvoeringsdatum" komen binnen in `info@ecofinity.eu` (instelbaar met
`MAIL_REPLY_MAILBOX`, `off` = niet lezen). Elke ronde (5 min) bekijkt de cockpit enkel de nieuwe mails in
Postvak IN. Komt een mail van een adres waarnaar een voorstel ging (project nog op "Uitvoering ingepland",
niet bevestigd) en is het een antwoord (RE:/Antw:) of staat "uitvoeringsdatum" in het onderwerp, dan:
- komt de mail als notitie bij de deal in Teamleader (de mail zelf blijft in de mailbox staan);
- duidelijk akkoord ("ok", "akkoord", "past", "prima"… zonder voorbehoud of vraag) → afspraak bevestigd en
  bevestigingsmail verstuurd;
- anders → de Kanbankaart toont ✉ "klant antwoordde — nakijken" met de tekst.

**Leesrecht op info@** (zelfde aanpak als hierboven):

```powershell
New-ManagementScope -Name "Cockpit - infobox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'info@ecofinity.eu'"
New-ManagementRoleAssignment -App <client-ID> -Role "Application Mail.Read" -CustomResourceScope "Cockpit - infobox"
```

## Contactformulieren van de website → nieuwe klant in Teamleader

Mails van het websiteformulier (afzender `noreply@ecofinity.eu`, instelbaar met `MAIL_CONTACTFORM_SENDERS`)
in Postvak IN van `info@ecofinity.eu` (instelbaar met `MAIL_CONTACTFORM_MAILBOX`, `off` = uit) worden elke
ronde (5 min) gelezen:
- klant nog niet in Teamleader (geen contact/bedrijf met hetzelfde e-mailadres of telefoonnummer — **nooit**
  op naam) → contact aanmaken met naam, e-mail, telefoon, adres (+ werfadres als leveradres als dat anders is),
  technieken en bericht in de opmerkingen, tag "Website lead"; daarna gaat de mail naar **Postvak IN/Verwerkt**
  (map wordt aangemaakt als ze ontbreekt);
- klant bestaat al → niets aanmaken, mail blijft in Postvak IN; in Instellingen → Klantmails kan je
  "Toch nieuwe klant" (bv. ander gezinslid) of "Afgehandeld" kiezen;
- formulier niet leesbaar → blijft staan, met "Opnieuw".

Standaard staat dit op **Voorbeeld** (niets aanmaken); zet het in Instellingen → Klantmails op **Aan**.

**Recht nodig: Mail.ReadWrite op info@** (het bestaande Mail.Read-recht volstaat niet om mails te verplaatsen):

```powershell
Connect-ExchangeOnline
New-ManagementRoleAssignment -App <client-ID> -Role "Application Mail.ReadWrite" -CustomResourceScope "Cockpit - infobox"
Test-ServicePrincipalAuthorization -Identity <client-ID> -Resource info@ecofinity.eu   # Application Mail.ReadWrite: InScope = True
```

De Teamleader-integratie moet contacten kunnen aanmaken (scope `contacts`).

## Keuringsverslagen en aanmelding bij Fluvius

**Projecten → Keuringsdagen → Verslagen & Fluvius**: pdf van de keurder kiezen → de cockpit leest de gegevens, stelt het project voor en bewaart het verslag (en het eendraadschema apart) in het klantdossier onder "04 Keuring & AREI". Fluvius heeft geen API voor aanmeldingen: de cockpit zet de velden klaar om over te nemen in Mijn Fluvius en houdt bij wat nog moet. Het rijksregisternummer wordt enkel op vraag uit Teamleader gelezen en niet bewaard. Verslagen uit de mailmap "Nog te verwerken keuringen" (onder Postvak IN van `MAIL_WATCH_MAILBOX`) verschijnen vanzelf in de lijst. Zodra het verslag volledig afgewerkt is (Fluvius in orde of niet nodig, gemaild naar de klant, factuur geregeld, geen verbeterd verslag meer gevraagd) gaat de mail naar "Verwerkte keuringen" (map wordt zelf aangemaakt); daarvoor is naast Mail.Read ook `Application Mail.ReadWrite` nodig op scope "Cockpit - mailbox Steven". Zonder dat recht werkt de rest gewoon en blijven de mails staan. De EAN van het verslag wordt vergeleken met de klantfiche: leeg = ingevuld, verschillend = de gebruiker kiest. Is de EAN op het verslag fout of ontbreekt ze, dan stelt de cockpit een antwoord op de mail van de keurder op (met de juiste EAN als die in Teamleader staat). Via **Keurder mailen** kan dat ook voor een foute naam, een fout adres of iets anders. Een verbeterd verslag met hetzelfde nummer vervangt het vorige. Bij een klant met hetzelfde adres in Teamleader stelt de cockpit die klant voor, ook als de voornaam anders geschreven is. De bevestigingsmail van Fluvius (no-reply@fluvius.be, in dezelfde mailbox, eender welke map) wordt op EAN + type gekoppeld: installatienummer en aanvraagnummer bij het project, status op aangemeld, de mail als .eml in "04 Keuring & AREI". De datum van indienstname is altijd de keuringsdatum; bij een laadpunt is het vermogen dat van het toestel. Nummer, datum, type, serienummer, vermogen, EAN en Fluvius-status staan ook op de projectpagina. Een keuring zonder project kan meteen gefactureerd worden: de cockpit maakt een losse bestelling en daaruit een conceptfactuur in Teamleader (btw van de laatste factuur van de klant, laatst gebruikte prijs per type). **Enkel mailen** is voor keuringen die niet aangemeld moeten worden (bv. een woning): bewaren, Fluvius op "niet nodig" en meteen de klantmail. Ontbreekt het rijksregisternummer, dan vraagt de klantmail `kr` ernaar (persoonlijke link); een nummer in een antwoord op info@ gaat naar de klantfiche en wordt uit alle notities geweerd. De klantmail (code `kv`, met het verslag in bijlage) is aanpasbaar in Instellingen → Klantmails; `[tekst](https://…)` alleen op een regel wordt een knop.

## Keuringen: voorstel keuringsdag + rijksregisternummer en EAN

1. **Instellingen → Keuringen**: voeg de keuringsdagen toe (datum + max. aantal klanten).
2. Zet je een kaart in **Keuring in te plannen** (met het vinkje "mail naar de klant"), dan krijgt de klant de eerstvolgende keuringsdag met vrije plaats en een persoonlijke link (`<PUBLIC_BASE_URL>/keuring/<token>`, 4 maanden geldig).
3. In het formulier bevestigt de klant de dag of kiest hij een van de volgende 3 keuringsdagen met plaats ("geen past" → ✉ nakijken), en vult hij zijn rijksregisternummer en EAN in (beide met controlegetal gecontroleerd).
4. RRN en EAN gaan rechtstreeks naar de eigen velden **"Rijksregister nummer"** en **"EAN"** op het contact (of bedrijf) in Teamleader. Daarna worden ze uit de cockpit-database gewist; de dealnotitie vermeldt het rijksregisternummer niet.
   Ontbreekt het rijksregisternummer of de EAN 4 dagen na onze laatste vraag (Instellingen → Keuringen, 0 = uit), dan krijgt de klant automatisch een vriendelijke herinnering: hoogstens 2 keer, op werkdagen 9–17 u, één mail per klant, tekst `kh` in Instellingen → Klantmails. Een rijksregisternummer of EAN in een antwoord op info@ gaat vanzelf naar de klantfiche; antwoordt de klant iets anders, dan beginnen de dagen opnieuw te tellen. De afgedrukte dagfiche vermeldt de EAN-codes voor de keurder.
5. Bevestigd → de kaart wordt groen maar blijft in "Keuring in te plannen" tot de dagplanning (met het uur) gemaakt is.

`PUBLIC_BASE_URL` moet het publieke adres van de backend zijn. De Teamleader-integratie heeft rechten nodig om contacten/bedrijven te wijzigen en de eigen velden te lezen. Lukt het wegschrijven niet, dan staat de fout in de keuringspopup en probeert de cockpit het opnieuw.

## Klantmappen in de gedeelde mailbox (Offertes → Lopende projecten)

In `shared@ecofinity.eu` (instelbaar met `MAIL_FOLDERS_MAILBOX`, `off` = niet gebruiken) zoekt de cockpit
elke 20 minuten voor elke gewonnen deal met een lopend project de klantmap onder **Offertes** (ook in
submappen zoals PV of Warmtepompen) en verplaatst ze — met alle submappen — naar **Lopende projecten**.
Koppeling op klantnaam uit Teamleader (zonder accenten/hoofdletters/BV-NV, woordvolgorde maakt niet uit).
Enkel een eenduidige match wordt verplaatst; twijfel of niets gevonden → Instellingen → Klantmails, waar je
zelf de map kiest. Bestaat de klant al in Lopende projecten, dan wordt de inhoud samengevoegd en gaat de lege
offertemap naar Verwijderde items. Standaard staat dit op **Voorbeeld** (niets verplaatsen); zet het in
Instellingen → Klantmails op **Aan** als het overzicht klopt.

**Recht nodig: Mail.ReadWrite, enkel op de gedeelde mailbox** (zelfde aanpak als hierboven):

```powershell
Connect-ExchangeOnline
New-ManagementScope -Name "Cockpit - mailbox Shared" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'shared@ecofinity.eu'"
New-ManagementRoleAssignment -App <client-ID> -Role "Application Mail.ReadWrite" -CustomResourceScope "Cockpit - mailbox Shared"
Test-ServicePrincipalAuthorization -Identity <client-ID> -Resource shared@ecofinity.eu   # Application Mail.ReadWrite: InScope = True
```

## Cockpit-projecten (automatisch bij een gewonnen deal)

Elke syncronde krijgt een gewonnen deal (binnen `MISSING_PROJECT_WINDOW_DAYS`, standaard 60 dagen) zonder
project automatisch een **cockpit-project** (`ck-<deal-id>`), dat enkel in de cockpit bestaat. Het start in
"Bij bestelling"; alle fasen worden in de cockpit op klaar gezet. Een Teamleader-project voor dezelfde deal
wordt genegeerd. Het facturatieschema komt uit het dealveld (`30/70` of `30/30/30/10`); is dat leeg of
onbekend, dan staat "Facturatieschema bevestigen" op de Kanban-kaart en projectpagina, en wordt er geen
factuur gemaakt tot het gekozen is. Conceptfacturen worden zonder Teamleader-project aangemaakt; het
financieel overzicht gebruikt de facturen van de deal. "Project verwijderen…" op de projectpagina = geen
project nodig (de deal wordt niet opnieuw voorzien).

## Afspraakbevestiging en WhatsApp-herinnering (Planning)

In het venster "Nieuwe afspraak" staan twee vinkjes (standaard aan zodra een klant gekozen is):

- **Bevestigingsmail naar de klant**: vertrekt meteen na het bewaren, tekst in *Instellingen → Klantmails → Bevestiging afspraak (Planning)*.
- **WhatsApp-herinnering de avond ervoor**: vertrekt tussen 18:00 en 21:00 naar het gsm-nummer van de klant in Teamleader. Verzette of geannuleerde afspraken krijgen niets.

WhatsApp koppelen: Meta-bedrijfsaccount (geverifieerd) → WhatsApp Business-nummer → berichtsjabloon (categorie Utility, variabelen `{{1}}` aanspreking, `{{2}}` datum, `{{3}}` uur) laten goedkeuren → op Render `WHATSAPP_TOKEN` (permanent token van een systeemgebruiker) en `WHATSAPP_PHONE_NUMBER_ID` zetten. Sjabloonnaam en taal vul je in bij *Instellingen → Klantmails*.
