# Ecofinity — Teamleader-koppeling voor de Order & Project Cockpit

Dit is de backend die de bestaande zeven Teamleader-projectfasen (Bij bestelling → ... →
Administratie afgewerkt) rechtstreeks uit Teamleader haalt en via een eigen REST-API aanbiedt
aan de cockpit (`ecofinity-cockpit.html`). Teamleader blijft overal de *source of truth*;
deze backend voegt geen nieuwe of alternatieve fasenstructuur toe (zie sectie 1 & 17 van de
oorspronkelijke functionele spec).

## Architectuur in één oogopslag

```
Teamleader (deals, projecten, milestones/projectGroups)
        │  OAuth2 + webhooks + periodieke poll
        ▼
  Sync-engine (src/sync/syncEngine.js)
        │  past deriveCurrentProjectPhase() toe (src/phases/phaseModel.js)
        ▼
  Postgres  (deals · projects · project_phase_history · settings)
        │
        ▼
  REST-API  (src/api/cockpitRoutes.js)  ──►  Order & Project Cockpit (frontend)
```

Twee databronnen implementeren exact hetzelfde contract, zodat de rest van het systeem niet
hoeft te weten welke actief is:

- **`MockDataProvider`** — ingebakken voorbeelddata (dezelfde 15 dossiers als in het
  frontend-concept). Handig om nu al te bouwen/testen, vóór de Teamleader-marketplace-app
  goedgekeurd is.
- **`LiveDataProvider`** — leest uit Postgres, gevuld door de sync-engine.

Schakelen gebeurt met één env-variabele: `MOCK_MODE=true|false`.

## Snel starten (mock-modus, geen Teamleader-account nodig)

```bash
npm install
cp .env.example .env        # MOCK_MODE=true staat al standaard aan
node src/server.js
curl http://localhost:4000/api/cockpit-data
```

Dit is al getest en werkt: alle 7 fasen, fase-afleiding (incl. de automatische
inconsistentie-detectie), deadline-status, en de instellingen-endpoints draaien.

## Live koppelen met Teamleader

1. **Registreer een integratie** op https://marketplace.focus.teamleader.eu/build
   (kan privaat blijven). Vul de whitelisted redirect-URI in
   (`<PUBLIC_BASE_URL>/oauth/callback`) en kies de scopes voor deals, projecten,
   milestones/projectGroups, timetracking, webhooks.
2. Vul `.env` aan met `TEAMLEADER_CLIENT_ID`, `TEAMLEADER_CLIENT_SECRET`,
   `PUBLIC_BASE_URL`, een willekeurige `WEBHOOK_SECRET_PATH`, en `DATABASE_URL`.
3. Zet `MOCK_MODE=false`.
4. Maak de database aan (het schema wordt automatisch aangemaakt/gecontroleerd bij het
   opstarten van de server — geen handmatige `psql`-stap nodig).
5. Start de server: `node src/server.js`.
6. Rond de koppeling af door in de browser naar `<PUBLIC_BASE_URL>/oauth/authorize` te gaan.
7. Registreer de webhooks: `curl -X POST <PUBLIC_BASE_URL>/admin/register-webhooks`.
8. Trigger een eerste volledige sync: `curl -X POST "<PUBLIC_BASE_URL>/admin/sync-now?full=true"`.

Daarna houdt de combinatie van webhooks (real-time) + de periodieke poll
(`POLL_INTERVAL_MINUTES`, veiligheidsnet) de database automatisch synchroon.

## Openstaande punten om te bevestigen bij het echte Teamleader-account

De publieke Teamleader-documentatie (developer.focus.teamleader.eu) bevestigt de
RPC-endpoints, OAuth2-flow, paginering, rate-limiting en het bestaan van
`accounts.projects-v2-status`, `milestones`/`projects-v2/projectGroups`, `webhooks.register`,
enz. Een paar dingen zijn accountspecifiek en dus best te verifiëren zodra jullie
marketplace-app actief is (in de code gemarkeerd met `LET OP` / `te bevestigen`):

1. **Deal → project-koppeling** (`src/teamleader/projectsApi.js#findProjectIdByDealId`) —
   gebruikt de `deal_id`-filter op de projects-listing (bevestigd aanwezig in de
   Teamleader-API-referentie). Als jullie account de koppeling toch via een custom field
   legt in plaats van deze directe filter, geeft deze functie stelselmatig `null` terug
   (= "Project ontbreekt" in de cockpit) — dat is dan het signaal om dit aan te passen naar
   een lookup op dat custom field in plaats van de `deal_id`-filter.
2. **Exacte veldnamen** voor opleverdatum/geschatte/geregistreerde tijd op milestones
   resp. projectGroups (`src/teamleader/projectsApi.js`) — de aanwezigheid van deze data is
   bevestigd in de Teamleader-changelog, de exacte JSON-sleutels zijn best-effort en te
   verifiëren met één test-call.
3. **Exacte webhook-type-namen** (`src/teamleader/webhooksApi.js`) — we registreren een
   ruime kandidatenlijst; niet-ondersteunde types falen individueel zonder de rest te
   blokkeren, en de periodieke poll vangt sowieso alles op.
4. **Legacy vs. Projects-v2** — wordt automatisch gedetecteerd via
   `accounts.projects-v2-status`; beide paden zijn geïmplementeerd.

Geen van deze punten verandert iets aan de kernarchitectuur of aan de 7 vaste fasen — het
zijn precisie-details in hoe we bij dezelfde data komen.

## REST-contract (wat de frontend nodig heeft)

- `GET /api/cockpit-data` — alles in één call: fasen, verrijkte projectenlijst
  (incl. `daysInPhase`, `deadlineStatus`, `hasIssue`, `phaseLabel`), doorlooptijd-KPI's,
  instellingen.
- `GET /api/projects/:dealId` — zelfde verrijking voor één dossier (projectdetailpagina).
- `GET/POST /api/settings/phase-mapping` — fase-aliassen (sectie 5: nieuwe/hernoemde
  Teamleader-fasen koppelen zonder de 7 basisfasen te wijzigen).
- `GET/PUT /api/settings/deadline-threshold` — de configureerbare grenswaarde uit sectie 9.

## Volgende stap voor de frontend

`ecofinity-cockpit.html` is al aangesloten: open de "Fase-instellingen"-pagina in de cockpit,
vul onder "Teamleader-koppeling" het adres van deze backend in (bv. `http://localhost:4000`
tijdens lokale ontwikkeling) en klik "Verbinden". Bij succes vervangt de cockpit de
demo-mockdata onmiddellijk door de live Teamleader-data — dashboard, wachtrijen, kanban,
doorlooptijd en projectdetail draaien dan allemaal op echte cijfers. Er gebeurt bewust
niets automatisch bij het opstarten van de cockpit: de backend-locatie verschilt per
omgeving (lokaal, staging, productie), dus de gebruiker verbindt zelf.

Let op: de cockpit-HTML draait doorgaans in de browser van de gebruiker (of in een
preview-sandbox), niet op hetzelfde toestel als deze backend. Zorg dat de backend
publiek/binnen het netwerk bereikbaar is vanaf waar de cockpit geopend wordt (lokaal:
`localhost` werkt enkel als beide op dezelfde machine draaien; anders een gedeeld
netwerkadres, een tunnel zoals ngrok voor test, of een echte hosting-omgeving).

## Offerte-opvolging (pagina "Offerte-opvolging")

Lijst van alle **open deals** uit Teamleader, met feedback en afsluiten vanuit de cockpit.
Alles wordt rechtstreeks naar Teamleader geschreven — Teamleader blijft de source of truth.

| Actie in de cockpit | Teamleader-call | Resultaat in Teamleader |
|---|---|---|
| Lijst laden | `deals.list` (`status: ['open']`, gecachet 5 min, knop "Vernieuwen") | — |
| Detail | `deals.info` → `quotations.info`, `notes.list` | — |
| Feedback opslaan | `notes.create` (subject = deal) | Notitie op de deal |
| Volgende opvolging | `deals.update` `estimated_closing_date` | Verwachte afsluitdatum |
| Verloren / elders besteld | `deals.lose` (`reason_id`, `extra_info`) | Deal verloren met reden |

REST-endpoints: `GET /api/quotes`, `GET /api/quotes/:dealId`, `POST /api/quotes/:dealId/notes`,
`PUT /api/quotes/:dealId/follow-up`, `POST /api/quotes/:dealId/lose` (vereist `"confirm": true`).

**Veiligheid:** schrijven kan enkel vanaf de origins in `ALLOWED_ORIGINS`
(standaard `https://ecofinity-creator.github.io`). Elke actie wordt gelogd in de tabel
`quote_followup_log` (wie/wat/wanneer); die tabel wordt automatisch aangemaakt bij opstart.

**Teamleader-rechten:** de integratie heeft naast `deals` ook leesrechten nodig op offertes,
notities, gebruikers en verliesredenen. Vink die scopes aan in de Teamleader Marketplace-app en
koppel daarna opnieuw via `/oauth/authorize`. Ontbreekt een scope, dan toont de pagina een
duidelijke foutmelding i.p.v. te crashen (namen van verantwoordelijken vallen dan terug op "—").

Test: `npm test` (businesslogica met een gesimuleerde Teamleader-API).

## Incident 28/11/2026 — alle projectkoppelingen weg

Een mislukte controle van de projectmodule (`accounts.projects-v2-status`) viel vroeger stilzwijgend
terug op "legacy", waardoor de sync geen projecten meer vond en bij elke deal de koppeling wiste.
Sindsdien gooit de detectie een fout i.p.v. te gokken (er wordt dan niets gewist).

Koppelingen opnieuw opbouwen (nieuwste bestellingen eerst):

```powershell
Invoke-RestMethod -Method Post https://ecofinity-cockpit-backend.onrender.com/admin/resync-all
Invoke-RestMethod https://ecofinity-cockpit-backend.onrender.com/admin/sync-status
```


## Live projectsync (sinds 28/11/2026)

De projectsync werkt zoals de offerte-opvolging: enkel wat **loopt** wordt opgehaald.

Elke `PROJECT_SYNC_MINUTES` (standaard 5) één ronde:
1. alle lopende projecten (`projects-v2/projects.list`, filter `status: open`);
2. per lopend project de fasegroepen → huidige fase (fase afgerond = einddatum voorbij;
   groepen hebben in Teamleader geen status-veld);
3. onbekende deals → `deals.info` (besteldatum + klant);
4. projecten die niet meer lopen → afgewerkt;
5. de 300 meest recente gewonnen deals → "project ontbreekt" klopt.

Geen wachtrij of hersync meer. `POST /admin/sync-now` start meteen een ronde (de cron-pinger
mag blijven pingen); `GET /admin/sync-status` toont onder `liveSync` de laatste ronde.

Instellingen (env): `PROJECT_SYNC_MINUTES` (5), `MISSING_PROJECT_WINDOW_DAYS` (60 — oudere
gewonnen deals zonder project worden niet meer als actiepunt getoond),
`TEAMLEADER_MIN_INTERVAL_MS` (400 — bij HTTP 429 wacht de client automatisch).

## Conceptfacturen vanuit de Kanban

Zet je in de Kanban een fase op klaar waar een facturatieschijf bij hoort, dan maakt de cockpit
(vinkje staat standaard aan) een **conceptfactuur** in Teamleader, gekoppeld aan het project.
Boeken en versturen doet de boekhouding in Teamleader.

| Fase op klaar | 30/70 (standaard) | 30/30/30/10 |
|---|---|---|
| Bij bestelling | 30% | 30% |
| Uitvoering in te plannen (kaart → ingepland) | – | 30% |
| Uitvoering ingepland (kaart → uitvoering afgewerkt) | – | 30% |
| Uitvoering afgewerkt (kaart → administratie afgewerkt) | 70% + Documentatie + Onderhoud | 10% + Documentatie + Onderhoud |

- Schema: een custom field op de deal met waarde `30/30/30/10`; anders 30/70.
- Bedrag en btw: aanvaarde offerte van de deal (per btw-tarief een lijn, zelfde btw-tarief als op de offerte).
- Elke schijf maximaal één keer per project (`cockpit_invoices`).
- Betaaltermijn: zoals ingesteld bij de klant in Teamleader (anders de Teamleader-standaard).
- Scopes nodig: `invoices`, `products` (naast deals, projects, quotations, users).

## Klantmails bij een faseovergang

Bij het verslepen op de Kanban kan de cockpit de klant mailen (vinkje standaard aan) bij:
"Materialen in afwachting van levering", "Geleverd, wachten op OK", "Uitvoering ingepland",
"Uitvoering afgewerkt" en "Administratie afgewerkt" (met vraag naar een Google-review).
De teksten staan in **Fase-instellingen → Klantmails**: één basismail per fase, optioneel een eigen
versie per projecttype. In de popup kan je de mail nog aanpassen; ontbreekt een invulveld
(`[… invullen]`), dan vertrekt de mail pas na aanvullen. Elke mail wordt bewaard in `customer_mails`.
Een mislukte mail draait de faseovergang niet terug.

### Microsoft 365 koppelen (eenmalig, door een Microsoft 365-beheerder)
1. https://entra.microsoft.com → **App-registraties → Nieuwe registratie**, naam "Ecofinity Cockpit Mail",
   enkel deze organisatie. Geen redirect-URI nodig.
2. **API-machtigingen → Machtiging toevoegen → Microsoft Graph → Toepassingsmachtigingen → `Mail.Send`**,
   daarna **Beheerderstoestemming verlenen**.
3. **Certificaten & geheimen → Nieuw clientgeheim** (noteer de waarde meteen).
4. Aanbevolen: beperk de app tot de mailbox info@ecofinity.eu met een *application access policy*
   (Exchange Online PowerShell: `New-ApplicationAccessPolicy -AppId <client-id> -PolicyScopeGroupId info@ecofinity.eu -AccessRight RestrictAccess`).
5. Render → omgevingsvariabelen: `MS_TENANT_ID` (Directory/tenant-ID), `MS_CLIENT_ID` (Application/client-ID),
   `MS_CLIENT_SECRET` (geheim), optioneel `MAIL_FROM` (standaard `info@ecofinity.eu`).

Mails vertrekken via Microsoft Graph vanaf info@ecofinity.eu en komen in "Verzonden items".
Vul in de instellingen eventueel je Teamleader-trackingadres in als bcc, zodat de mail ook bij de klant in Teamleader verschijnt.

## Aanmelden (login)

De cockpit vraagt een aanmelding met e-mail + wachtwoord zodra er minstens één gebruiker bestaat.

1. Render → *ecofinity-cockpit-backend* → **Environment** → voeg `SETUP_CODE` toe (zelfgekozen, min. 8 tekens).
2. Na de herstart: cockpit → **Fase-instellingen → Aanmelden → Eerste beheerder aanmaken**: installatiecode,
   naam, e-mail en wachtwoord (min. 10 tekens). Vanaf dan is aanmelden verplicht.
3. Collega's toevoegen: **Fase-instellingen → Gebruikers** (enkel beheerders). Geef het tijdelijke wachtwoord
   persoonlijk door; ieder wijzigt het daarna zelf.

Gebruikersniveaus: **Beheerder** (alles), **Supervisor** (alles behalve gebruikers beheren), **Gebruiker** (geen financiële
gegevens: de server haalt bedragen uit elk antwoord en weigert /api/finance; menu Financieel verborgen). De
technische /admin-diagnose is enkel voor beheerders.

Technisch: wachtwoorden als scrypt-hash, sessietoken van 30 dagen (enkel de SHA-256-hash in de database),
max. 10 mislukte pogingen per 15 min. Open zonder aanmelding blijven: `/api/auth/*`, de Teamleader-webhooks
en OAuth, `POST /admin/sync-now` (cron) en de doorverwijzing `GET /api/deals/:id/teamleader`.
Alle andere `/api`- en `/admin`-routes vragen `Authorization: Bearer <token>`.

## Nuttige links

Menu **Nuttige links**: leveranciersportalen e.d. per categorie, door alle gebruikers te beheren
(tabel `useful_links`). Bewaar er geen wachtwoorden, enkel eventueel de gebruikersnaam.

## Documenten in SharePoint

Menu **Documenten**: per klant een map, per project een submap met vaste submappen (instelbaar in
Fase-instellingen → Documenten). Mappen worden automatisch aangemaakt voor lopende projecten (10 per sync),
of meteen bij het openen van een project. Upload (slepen), downloaden, hernoemen, verwijderen (→ prullenbak
van SharePoint). De map "05 Facturen" (instelbaar) is onzichtbaar voor het niveau Gebruiker.
De bestanden staan enkel in SharePoint; de cockpit bewaart enkel welke map bij welk project hoort.

### Eenmalig instellen (Microsoft 365-beheerder) — één app voor klantmails én documenten
1. **SharePoint-site**: https://www.office.com → SharePoint → *Site maken* → Teamsite "Ecofinity Dossiers".
   Noteer het adres, bv. `https://ecofinity.sharepoint.com/sites/Dossiers`.
2. **App registreren**: https://entra.microsoft.com → *Identiteit → Toepassingen → App-registraties → Nieuwe registratie*,
   naam "Ecofinity Cockpit", enkel deze organisatie. Noteer **Application (client) ID** en **Directory (tenant) ID**.
3. **API-machtigingen** → *Machtiging toevoegen → Microsoft Graph → Toepassingsmachtigingen*:
   `Mail.Send` en `Sites.Selected` → **Beheerderstoestemming verlenen**.
4. **Certificaten & geheimen → Nieuw clientgeheim** (24 maanden) → kopieer meteen de *Waarde*.
5. **De app toegang geven tot enkel de site "Dossiers"** (Sites.Selected geeft standaard toegang tot geen enkele site):
   via https://developer.microsoft.com/graph/graph-explorer, aangemeld als beheerder:
   - `GET https://graph.microsoft.com/v1.0/sites/ecofinity.sharepoint.com:/sites/Dossiers` → kopieer `id`
     (bij de eerste keer: *Modify permissions* → `Sites.FullControl.All` toestemming geven).
   - `POST https://graph.microsoft.com/v1.0/sites/<id>/permissions` met body
     `{"roles":["write"],"grantedToIdentities":[{"application":{"id":"<client-id>","displayName":"Ecofinity Cockpit"}}]}`
6. **Render → Environment**: `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `SHAREPOINT_SITE_URL`
   (en optioneel `MAIL_FROM`, standaard info@ecofinity.eu). Na de herstart: Fase-instellingen → Documenten →
   *Verbinding testen*.

## Handleidingen (toestellen)

Menu **Handleidingen**: zelfde SharePoint-site als de documenten (`SHAREPOINT_SITE_URL`), maar in de
hoofdmap `Handleidingen / <categorie> / <merk> / <toestel>`. De map wordt automatisch aangemaakt.
Per toestel maakt de cockpit een QR-code (knop "QR-code / sticker afdrukken") die naar
`<cockpit-URL>#handleiding=<id>` leidt; na aanmelden opent de cockpit meteen dat toestel.

## Bedrijfscijfers uit Yuki

Financieel → **Bedrijfscijfers**: omzet, brutomarge, EBITDA en nettomarge per week, maand en jaar, plus
liquiditeit, solvabiliteit en klanten-/leverancierskrediet. De server leest via de Yuki Accounting-webservice
(`GLAccountBalance`) de saldibalans op elke zondag, elk maandeinde en vandaag, en rekent de verschillen uit
(Belgisch rekeningstelsel: 60–67 kosten, 70–77 opbrengsten). Saldi worden bewaard in `yuki_balances`;
vandaag wordt elk uur, de laatste 6 weken dagelijks en oudere weken wekelijks opnieuw opgehaald.
Instellen: `YUKI_API_KEY` en `YUKI_ADMIN_ID` in Render (zie `.env.example`).

## Planning (agenda)

Menu **Planning**: weekrooster met de dagen als rijen en de medewerkers als kolommen (overgenomen uit het losse
Teamleader-planner-project). Voorlopig is de Teamleader-agenda de bron:

| Route | Teamleader |
|---|---|
| `GET /api/agenda?from=YYYY-MM-DD&to=YYYY-MM-DD[&fresh=1]` | `events.list` (+ `users.list`, `activityTypes.list`, klantnamen via `contacts.list`/`companies.list`), 60 s gecachet |
| `POST /api/agenda/events` | `events.create` (titel, soort, start/einde, medewerkers, klant/deal-koppeling) |
| `PUT /api/agenda/events/:id` | `events.update` — verzet ook de uitvoeringsafspraak van een gekoppeld project in de cockpit |
| `POST /api/agenda/events/:id/cancel` | `events.cancel` (`events.delete` bestaat niet) |

**Verlof** komt uit Teamleader (`users.listDaysOff` per gebruiker + `dayOffTypes.list`, scope `users`) en staat in het
grijs; goedgekeurd verlof blokkeert inplannen (scherm én backend, HTTP 409). Aangevraagd verlof wordt getoond maar blokkeert niet.

**Extra teamleden** (stagiairs, onderaannemers… zonder Teamleader-licentie) beheer je via *Team* (`/api/agenda/members`).
Afspraken met enkel extra teamleden en hun verlof staan in `agenda_local_events`; gaan ze mee op een Teamleader-afspraak,
dan wordt dat bijgehouden in `agenda_event_extras`. Komt er later een Teamleader-gebruiker bij (of valt die weg), dan
verhuist de afspraak automatisch naar (of uit) Teamleader.

Alle Teamleader-aanroepen zitten in `TeamleaderAgendaSource` (`src/planning/agendaService.js`). Wordt de cockpit later
zelf de agenda, dan volstaat een andere bron met dezelfde methodes (`list`, `create`, `update`, `cancel`, `users`,
`activityTypes`, `customerNames`); scherm en routes blijven ongewijzigd.
