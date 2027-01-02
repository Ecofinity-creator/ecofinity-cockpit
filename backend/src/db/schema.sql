-- Ecofinity Order & Project Cockpit — databaseschema
-- Bewaart een genormaliseerde kopie van Teamleader-data zodat het dashboard/de wachtrijen
-- snel te bevragen zijn zonder bij elke pageview de Teamleader-API te raadplegen.
-- Teamleader blijft de source of truth; deze tabellen zijn een ververste cache + historiek.

CREATE TABLE IF NOT EXISTS deals (
  deal_id            TEXT PRIMARY KEY,
  customer           TEXT NOT NULL,
  title              TEXT,
  deal_closed_at     DATE NOT NULL,        -- besteldatum, UITSLUITEND van de deal
  priority_rank      INTEGER,              -- herberekend na elke sync, op basis van deal_closed_at
  has_linked_project BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Link naar de deal in Teamleader (deals.info → web_url); oudere rijen worden bij de eerste klik aangevuld.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS web_url TEXT;
-- Dealwaarde (verkoopprijs excl. btw) uit Teamleader, voor de Kanban-totalen.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS estimated_value NUMERIC;

CREATE TABLE IF NOT EXISTS projects (
  project_id          TEXT PRIMARY KEY,
  deal_id             TEXT NOT NULL REFERENCES deals(deal_id) ON DELETE CASCADE,
  project_title       TEXT,
  current_phase_code  TEXT,                -- '01'..'07', of NULL (onbekende fase / geen koppeling)
  closed              BOOLEAN NOT NULL DEFAULT FALSE,
  data_issue          TEXT,                -- ingevuld door deriveCurrentProjectPhase() bij inconsistentie
  unknown_phase_label TEXT,                -- ingevuld als Teamleader een niet-gemapte fase gebruikt
  hold_reason         TEXT,                -- handmatige blokkering (sectie 13), los van de fase zelf
  hold_note           TEXT,
  synced_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_deal ON projects(deal_id);
-- ID van hetzelfde project in de oude projectmodule (daar werkt Ecofinity; nodig voor de link
-- https://focus.teamleader.eu/web/projects/<id>/work-breakdown).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS legacy_project_id TEXT;
-- Fase die ENKEL in de cockpit geldt ("Geleverd, wachten op OK" voor lopende projecten zonder die
-- fase in Teamleader). Geldt alleen zolang Teamleader op "Uitvoering in te plannen" (04) staat;
-- schuift het project in Teamleader verder, dan wist de sync ze automatisch.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS cockpit_phase_code TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS cockpit_phase_since TIMESTAMPTZ;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS cockpit_phase_by TEXT;
-- "In uitvoering" zonder vervolgafspraak (bv. doe-het-zelf: de klant werkt zelf verder)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS cockpit_no_followup BOOLEAN NOT NULL DEFAULT FALSE;
-- Opvolgvelden enkel in de cockpit (de sync raakt ze niet aan):
--  * bevestigde leverdatum (fase "Materialen in afwachting van levering")
--  * waarop wachten we (fase "Geleverd, wachten op OK")
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_date DATE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_note TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS waiting_for TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS waiting_note TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS followup_by TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS followup_at TIMESTAMPTZ;

-- Eén rij per fase per project: historiek + opleverdata + geregistreerde/geschatte tijd
-- (dit voedt zowel de "Werkoverzicht"-tabel als de doorlooptijd-KPI's in sectie 14).
CREATE TABLE IF NOT EXISTS project_phase_history (
  id                SERIAL PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  phase_code        TEXT NOT NULL,          -- '01'..'07'
  done              BOOLEAN NOT NULL DEFAULT FALSE,
  entered_at        TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  planned_ends_on   DATE,                   -- "opleverdatum" uit Teamleader
  time_estimated_seconds INTEGER,
  time_registered_seconds INTEGER,
  UNIQUE (project_id, phase_code)
);

-- Uitvoeringsafspraak (fase 05) — datum/tijd/team, rechtstreeks uit de Teamleader-planning/agenda.
CREATE TABLE IF NOT EXISTS project_installations (
  project_id   TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
  install_date DATE,
  start_time   TIME,
  end_time     TIME,
  team_label   TEXT
);

-- Fase-aliassen (sectie 5-configuratiepagina): koppelt afwijkende Teamleader-fasenamen
-- aan één van de 7 vaste interne fasecodes, zonder ooit de 7 fasen zelf te wijzigen.
CREATE TABLE IF NOT EXISTS phase_aliases (
  alias TEXT PRIMARY KEY,
  code  TEXT NOT NULL CHECK (code IN ('01','02','03','04','05','06','07'))
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);
-- verwachte keys: 'attention_threshold_days', 'oauth_tokens', 'last_sync_at'

CREATE TABLE IF NOT EXISTS sync_issues (
  id         SERIAL PRIMARY KEY,
  deal_id    TEXT,
  message    TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Offerte-opvolging: log van acties die via de cockpit naar Teamleader geschreven werden.
-- Teamleader blijft de bron (notitie op de deal / deals.lose / deals.update); dit is enkel
-- een spoor van wie wat wanneer deed, en voedt de kolom "laatste feedback" in de lijst.
CREATE TABLE IF NOT EXISTS quote_followup_log (
  id         SERIAL PRIMARY KEY,
  deal_id    TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('note','follow_up','lost')),
  content    TEXT,
  author     TEXT,
  extra      JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_quote_log_deal ON quote_followup_log(deal_id, created_at DESC);

-- Afloop van deals die via de cockpit opgevolgd werden (voor het scorebord). Gewonnen/verloren
-- is definitief, dus één keer opzoeken volstaat.
CREATE TABLE IF NOT EXISTS quote_outcomes (
  deal_id    TEXT PRIMARY KEY,
  status     TEXT NOT NULL,
  value      NUMERIC,
  currency   TEXT,
  closed_at  TIMESTAMPTZ,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fasewijzigingen die vanuit de Kanban naar Teamleader geschreven werden (audit).
CREATE TABLE IF NOT EXISTS phase_writes (
  id                  BIGSERIAL PRIMARY KEY,
  project_id          TEXT NOT NULL,
  legacy_milestone_id TEXT NOT NULL,
  phase_code          TEXT NOT NULL,
  author              TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Conceptfacturen die de cockpit in Teamleader aanmaakte (één per project per schijf).
CREATE TABLE IF NOT EXISTS cockpit_invoices (
  id          BIGSERIAL PRIMARY KEY,
  project_id  TEXT NOT NULL,
  deal_id     TEXT,
  installment TEXT NOT NULL,              -- bestelling | levering | plaatsing | afwerking
  label       TEXT,
  pct         NUMERIC,
  amount_excl NUMERIC,
  invoice_id  TEXT,
  author      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, installment)
);

-- Factuur die in de cockpit aan een cockpitproject gekoppeld werd (project bestaat niet in Teamleader).
CREATE TABLE IF NOT EXISTS invoice_project_links (
  invoice_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  author     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_invoice_project_links_project ON invoice_project_links(project_id);

-- Financiële gegevens uit de aanvaarde offerte (cache).
CREATE TABLE IF NOT EXISTS deal_financials (
  deal_id        TEXT PRIMARY KEY,
  quotation_id   TEXT,
  quotation_name TEXT,
  total_excl     NUMERIC,
  purchase_price NUMERIC,
  taxes          JSONB,
  scheme         TEXT,
  fetched_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- In te plannen interventies (telefoontjes van klanten die nog ingepland moeten worden).
CREATE TABLE IF NOT EXISTS interventions (
  id               BIGSERIAL PRIMARY KEY,
  customer_type    TEXT,              -- contact | company | NULL (vrije naam)
  customer_id      TEXT,
  customer_name    TEXT NOT NULL,
  customer_phone   TEXT,
  customer_address TEXT,
  description      TEXT NOT NULL,
  urgency          TEXT NOT NULL DEFAULT 'normaal',   -- normaal | dringend
  status           TEXT NOT NULL DEFAULT 'open',      -- open | ingepland | afgewerkt | geannuleerd
  planned_date     DATE,
  note             TEXT,
  created_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by       TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Uitleningen aan klanten.
CREATE TABLE IF NOT EXISTS loans (
  id               BIGSERIAL PRIMARY KEY,
  customer_type    TEXT,
  customer_id      TEXT,
  customer_name    TEXT NOT NULL,
  customer_phone   TEXT,
  customer_address TEXT,
  item             TEXT NOT NULL,
  loaned_on        DATE NOT NULL DEFAULT CURRENT_DATE,
  expected_back    DATE,
  returned_on      DATE,
  note             TEXT,
  created_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by       TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Uitleningen: wie leende uit / wie nam terug aan (medewerker uit Teamleader; naam bewaard voor de historiek).
ALTER TABLE loans ADD COLUMN IF NOT EXISTS loaned_by_id TEXT;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS loaned_by_name TEXT;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS received_by_id TEXT;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS received_by_name TEXT;

-- Dagelijkse stand van het scorebord (laatste stand van die dag), voor de grafiek.
CREATE TABLE IF NOT EXISTS quote_stats_daily (
  day             DATE PRIMARY KEY,
  call_after_days INT NOT NULL,
  due             INT NOT NULL,
  followed        INT NOT NULL,
  won_count       INT NOT NULL,
  won_value       NUMERIC NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Automatische opvolgdatum (offertedatum + 3 dagen) voor nieuwe open deals. 'baseline' = deals die
-- er al waren toen dit aanging (niet aangeraakt), 'set' = datum gezet, 'skipped' = geen offerte gevonden.
CREATE TABLE IF NOT EXISTS quote_auto_followup (
  deal_id     TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  follow_date DATE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Klantmails bij faseovergangen: teksten (aanpasbaar in Instellingen) en verzonden mails.
-- type_key '' = basismail voor de fase; anders een eigen versie per projecttype (typefilter-sleutel).
CREATE TABLE IF NOT EXISTS mail_templates (
  phase_code TEXT NOT NULL,
  type_key   TEXT NOT NULL DEFAULT '',
  enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (phase_code, type_key)
);
CREATE TABLE IF NOT EXISTS customer_mails (
  id         SERIAL PRIMARY KEY,
  project_id TEXT NOT NULL,
  deal_id    TEXT,
  phase_code TEXT NOT NULL,
  to_email   TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL,          -- 'sent' | 'failed'
  error      TEXT,
  author     TEXT,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_customer_mails_project ON customer_mails(project_id, phase_code);

-- Financiële opvolging: totaal gefactureerd per lopend project (alle facturen in Teamleader die aan
-- het project hangen, ook manuele). Cache, in porties ververst tijdens de sync.
CREATE TABLE IF NOT EXISTS project_invoice_totals (
  project_id    TEXT PRIMARY KEY,
  invoiced_excl NUMERIC NOT NULL DEFAULT 0,   -- geboekt (niet-concept)
  drafts_excl   NUMERIC NOT NULL DEFAULT 0,   -- concepten
  paid_excl     NUMERIC NOT NULL DEFAULT 0,
  invoice_count INTEGER NOT NULL DEFAULT 0,
  invoices      JSONB,
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Financiële standen per dag (voorschotten zonder geleverd materiaal, materiaal bij ons, nog te
-- factureren). Per maand toont de cockpit de laatste stand van die maand.
CREATE TABLE IF NOT EXISTS finance_snapshots (
  snap_date     DATE PRIMARY KEY,
  not_delivered NUMERIC NOT NULL,
  in_stock_cost NUMERIC NOT NULL,
  in_stock_sell NUMERIC NOT NULL,
  executed_open NUMERIC NOT NULL,
  pending       INTEGER NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Aanmelden op de cockpit (wachtwoord = scrypt-hash; sessietoken enkel als SHA-256-hash).
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);
-- menu-items die voor deze gebruiker uit staan (Instellingen → Gebruikers → Menu per gebruiker)
ALTER TABLE users ADD COLUMN IF NOT EXISTS menu_hidden JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
DELETE FROM sessions WHERE expires_at < now();

-- Nuttige links (leveranciersportalen e.d.). Geen wachtwoorden: enkel eventueel de gebruikersnaam.
CREATE TABLE IF NOT EXISTS useful_links (
  id         SERIAL PRIMARY KEY,
  category   TEXT NOT NULL DEFAULT 'Algemeen',
  title      TEXT NOT NULL,
  url        TEXT NOT NULL,
  note       TEXT,
  username   TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT,
  updated_at TIMESTAMPTZ
);

-- Gebruikersniveaus: beheerder, supervisor (alles behalve gebruikersbeheer), gebruiker (geen financiële gegevens).
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','supervisor','user'));

-- Tweestapsverificatie: authenticator-app (TOTP) + herstelcodes (enkel SHA-256), koppeling met Microsoft (Entra oid),
-- en per sessie hoe ze gestart is (password / totp / microsoft) voor het beleid "MFA verplicht".
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret     TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending    TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step  BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_codes  JSONB;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ms_oid          TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ms_oid ON users(ms_oid) WHERE ms_oid IS NOT NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS method TEXT;

-- Documenten (SharePoint): welke map hoort bij welk project. De bestanden zelf staan enkel in SharePoint.
CREATE TABLE IF NOT EXISTS document_folders (
  project_id TEXT PRIMARY KEY,
  folder_id  TEXT NOT NULL,
  web_url    TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Klantdossiers die al in de nieuwe indeling staan (documents/dossierLayout.js).
CREATE TABLE IF NOT EXISTS document_dossiers (
  folder_id TEXT PRIMARY KEY,
  name      TEXT,
  version   INTEGER NOT NULL,
  done_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  result    JSONB
);

-- Uitvoeringsafspraken uit de Teamleader-agenda (sync/installationSync.js).
ALTER TABLE project_installations ADD COLUMN IF NOT EXISTS event_id TEXT;
ALTER TABLE project_installations ADD COLUMN IF NOT EXISTS event_title TEXT;
ALTER TABLE project_installations ADD COLUMN IF NOT EXISTS synced_at TIMESTAMPTZ;
-- Teamleader-klant van de deal (contact of bedrijf), om agenda-afspraken op klant te koppelen ('' = geen klant).
ALTER TABLE deals ADD COLUMN IF NOT EXISTS customer_tl_id TEXT;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS customer_tl_type TEXT;
-- Fout bij het ophalen van de facturen van een project (blokkeert de rest niet meer).
ALTER TABLE project_invoice_totals ADD COLUMN IF NOT EXISTS error TEXT;
ALTER TABLE project_invoice_totals ALTER COLUMN invoices DROP NOT NULL;
-- Fout bij het ophalen van de offertebedragen (blokkeert de volgende deals niet meer).
ALTER TABLE deal_financials ADD COLUMN IF NOT EXISTS error TEXT;
-- voorziene uren uit de werklijnen van de aanvaarde offerte; planned_unclear = werklijnen zonder herkenbare uren
ALTER TABLE deal_financials ADD COLUMN IF NOT EXISTS planned_hours NUMERIC(9,2);
ALTER TABLE deal_financials ADD COLUMN IF NOT EXISTS planned_unclear TEXT;
ALTER TABLE deal_financials ADD COLUMN IF NOT EXISTS planned_at TIMESTAMPTZ;

-- Nuttige links: gevonden icoontje (data-URI) + wanneer gezocht
ALTER TABLE useful_links ADD COLUMN IF NOT EXISTS icon TEXT;
ALTER TABLE useful_links ADD COLUMN IF NOT EXISTS icon_checked_at TIMESTAMPTZ;

-- Materiaal & leveranciers: waar bestellen we wat
CREATE TABLE IF NOT EXISTS suppliers (
  id              SERIAL PRIMARY KEY,
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'leverancier',   -- leverancier | groothandel | fabrikant
  webshop_url     TEXT,
  customer_number TEXT,
  contact_name    TEXT,
  phone           TEXT,
  email           TEXT,
  note            TEXT,
  icon            TEXT,
  icon_checked_at TIMESTAMPTZ,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by      TEXT,
  updated_at      TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS material_items (
  id              SERIAL PRIMARY KEY,
  grp             TEXT NOT NULL DEFAULT 'Algemeen',
  name            TEXT NOT NULL,
  supplier_id     INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  alt_supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  wholesaler_id   INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  url             TEXT,
  alt_url         TEXT,
  lead_time       TEXT,
  note            TEXT,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by      TEXT,
  updated_at      TIMESTAMPTZ
);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS webshop_login TEXT;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS teamleader_company_id TEXT;
ALTER TABLE material_items ADD COLUMN IF NOT EXISTS alt_wholesaler_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL;

-- Yuki: saldibalans per datum (voor de bedrijfscijfers per week/maand/jaar)
CREATE TABLE IF NOT EXISTS yuki_balances (
  as_of      DATE PRIMARY KEY,
  accounts   JSONB NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Aankopen per leverancier en maand uit Yuki (excl. btw); entity = main (Ecofinity) | group (ISJA, de activiteit van vóór de
-- splitsing in 2025); grp = 60 handelsgoederen | 61 diensten; contact '' = geen leverancier. Kopie van Yuki, vult zichzelf opnieuw.
DROP TABLE IF EXISTS yuki_supplier_months;
DROP TABLE IF EXISTS yuki_supplier_fetch;
CREATE TABLE IF NOT EXISTS yuki_purchase_months (
  entity   TEXT NOT NULL,
  month    DATE NOT NULL,
  contact  TEXT NOT NULL,
  grp      TEXT NOT NULL,
  amount   NUMERIC(14,2) NOT NULL,
  n        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entity, month, grp, contact)
);
CREATE TABLE IF NOT EXISTS yuki_purchase_fetch (
  entity     TEXT NOT NULL,
  month      DATE NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (entity, month)
);
-- Saldi van de tweede vennootschap (andere administratie in Yuki), voor de cijfers van de groep
CREATE TABLE IF NOT EXISTS yuki_group_balances (
  admin_id   TEXT NOT NULL,
  as_of      DATE NOT NULL,
  accounts   JSONB NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (admin_id, as_of)
);
-- Interventies: wanneer en door wie afgewerkt/geannuleerd (bestaande: laatste wijziging als beste schatting)
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS done_at TIMESTAMPTZ;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS done_by TEXT;
UPDATE interventions SET done_at = updated_at, done_by = updated_by
  WHERE status IN ('afgewerkt','geannuleerd') AND done_at IS NULL;

-- Projecten waarvan de fasen in de cockpit beheerd worden (in Teamleader enkel facturatieschijven):
-- welke fasen in de cockpit op klaar gezet werden.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS cockpit_managed BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS local_phase_done (
  project_id TEXT NOT NULL,
  phase_code TEXT NOT NULL,
  done_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  author TEXT,
  PRIMARY KEY (project_id, phase_code)
);

-- Mailbox meevolgen (offerte-opvolging): verwerkte mails (enkel die van/aan klanten met open offerte)
-- en opgezochte e-mailadressen (Teamleader-klant of niet), om niet telkens opnieuw te zoeken.
CREATE TABLE IF NOT EXISTS mail_followup_seen (
  message_key TEXT PRIMARY KEY,
  deal_ids TEXT[] NOT NULL DEFAULT '{}',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mail_address_lookup (
  address TEXT PRIMARY KEY,
  contact_ids TEXT[] NOT NULL DEFAULT '{}',
  company_ids TEXT[] NOT NULL DEFAULT '{}',
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Contactformulieren van de website in info@ -> nieuwe klant in Teamleader (zie mail/contactFormService.js)
CREATE TABLE IF NOT EXISTS contact_form_mails (
  message_key TEXT PRIMARY KEY,
  received_at TIMESTAMPTZ,
  name TEXT,
  email TEXT,
  phone TEXT,
  status TEXT NOT NULL,          -- preview | preview-existing | created | existing | unreadable | error | force | skipped
  detail TEXT,
  contact_id TEXT,
  moved_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- ingelezen formuliervelden (naam, adres, technieken, bericht …) om in de cockpit open te klappen
ALTER TABLE contact_form_mails ADD COLUMN IF NOT EXISTS fields JSONB;

-- "Offerte online bekeken" (uit de Teamleader-meldingsmails, CloudSign). Per deal + offertetitel:
-- aantal keer bekeken (teller uit de mail) en eerste/laatste keer.
CREATE TABLE IF NOT EXISTS quote_views (
  deal_id TEXT NOT NULL,
  quote_title TEXT NOT NULL,
  viewer TEXT,
  view_count INT NOT NULL DEFAULT 1,
  first_viewed_at TIMESTAMPTZ NOT NULL,
  last_viewed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (deal_id, quote_title)
);
CREATE INDEX IF NOT EXISTS idx_quote_views_last ON quote_views(deal_id, last_viewed_at DESC);

-- Projecten die enkel in de cockpit bestaan (automatisch aangemaakt bij een gewonnen deal, geen
-- Teamleader-project). Fasen via local_phase_done; facturatieschema op het project (NULL = nog te
-- bevestigen). Een later Teamleader-project voor dezelfde deal wordt genegeerd.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS local_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS billing_scheme TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS created_in_cockpit_at TIMESTAMPTZ;
-- Gewonnen deals waarvoor bewust geen project nodig is (niet opnieuw automatisch aanmaken).
CREATE TABLE IF NOT EXISTS deal_no_project (
  deal_id TEXT PRIMARY KEY,
  author TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cockpit-project: orderbevestiging (manueel in Teamleader) als afvinkbare herinnering.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS order_confirmation_at TIMESTAMPTZ;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS order_confirmation_by TEXT;

-- Marge per project: geregistreerde uren (Teamleader timeTracking) en de klant van elke deal.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS customer_id TEXT;
CREATE TABLE IF NOT EXISTS time_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  started_on DATE,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  refs JSONB,
  customer_id TEXT,
  project_id TEXT,          -- automatisch bepaald
  manual_project_id TEXT,   -- manueel toegewezen in de cockpit (heeft voorrang)
  ambiguous BOOLEAN NOT NULL DEFAULT FALSE, -- klant had meerdere lopende projecten op die dag
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_time_entries_project ON time_entries(project_id);
CREATE INDEX IF NOT EXISTS idx_time_entries_customer ON time_entries(customer_id);
CREATE TABLE IF NOT EXISTS time_milestone_projects (
  milestone_id TEXT PRIMARY KEY,
  legacy_project_id TEXT
);

-- Uitleningen: herinneringsmail naar de klant als het materiaal niet tijdig terug is.
ALTER TABLE loans ADD COLUMN IF NOT EXISTS customer_email TEXT;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS reminders_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS reminder_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS last_reminder_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS loan_reminders (
  id        SERIAL PRIMARY KEY,
  loan_id   BIGINT NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  to_email  TEXT NOT NULL,
  subject   TEXT NOT NULL,
  body      TEXT NOT NULL,
  status    TEXT NOT NULL,          -- 'sent' | 'failed'
  error     TEXT,
  auto      BOOLEAN NOT NULL DEFAULT FALSE,
  author    TEXT,
  sent_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_loan_reminders_loan ON loan_reminders(loan_id);
ALTER TABLE loan_reminders ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'reminder';  -- 'reminder' | 'confirm'

-- Herstellingen: defecte toestellen die naar een hersteller gaan (enkel in de cockpit).
CREATE TABLE IF NOT EXISTS repairers (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  email      TEXT,
  phone      TEXT,
  address    TEXT,
  contact    TEXT,
  note       TEXT,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS repairs (
  id               SERIAL PRIMARY KEY,
  ref              TEXT UNIQUE,                     -- HST-2026-0001 (eigen referentie, op het label)
  brand            TEXT NOT NULL,
  model            TEXT,
  serial           TEXT,
  defect           TEXT NOT NULL,
  owner            TEXT,                            -- eigen toestel of van welke klant (optioneel)
  status           TEXT NOT NULL DEFAULT 'gemeld',  -- gemeld | te_verzenden | bij_hersteller | terug | geannuleerd
  repairer_id      INTEGER REFERENCES repairers(id),
  repairer_name    TEXT,
  repairer_ref     TEXT,                            -- referentie/RMA van de hersteller
  note             TEXT,
  return_note      TEXT,
  reported_by      TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  assigned_at      TIMESTAMPTZ,
  sent_at          TIMESTAMPTZ,
  returned_at      TIMESTAMPTZ,
  cancelled_at     TIMESTAMPTZ,
  reminder_count   INTEGER NOT NULL DEFAULT 0,
  last_reminder_at TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_repairs_status ON repairs(status);
CREATE INDEX IF NOT EXISTS idx_repairs_repairer_ref ON repairs(lower(repairer_ref));
CREATE TABLE IF NOT EXISTS repair_events (
  id        SERIAL PRIMARY KEY,
  repair_id INTEGER NOT NULL REFERENCES repairs(id) ON DELETE CASCADE,
  event     TEXT NOT NULL,
  detail    TEXT,
  author    TEXT,
  at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_repair_events_repair ON repair_events(repair_id);
-- Waar het toestel thuishoort (bv. bestelwagen), zodat het na herstelling terug op de juiste plaats komt.
ALTER TABLE repairs ADD COLUMN IF NOT EXISTS location TEXT;
-- Vaste lijst locaties (bestelwagens met nummerplaat, magazijn, …), beheerd in de cockpit.
CREATE TABLE IF NOT EXISTS repair_locations (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,   -- bv. "1-ABC-123"
  note       TEXT,                   -- bv. "bestelwagen Jonas"
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Foto's bij herstellingen en uitleningen (bestanden in SharePoint, hier enkel de verwijzing).
CREATE TABLE IF NOT EXISTS photo_folders (
  kind      TEXT NOT NULL,           -- 'herstelling' | 'uitlening'
  entity_id INTEGER NOT NULL,
  folder_id TEXT NOT NULL,
  PRIMARY KEY (kind, entity_id)
);
CREATE TABLE IF NOT EXISTS photos (
  id            SERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,
  entity_id     INTEGER NOT NULL,
  drive_item_id TEXT NOT NULL,
  name          TEXT NOT NULL,
  size          INTEGER,
  web_url       TEXT,
  caption       TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_photos_entity ON photos(kind, entity_id);

-- Verbruiksmateriaal: "laatste uit het rek genomen" -> te bestellen. Leverancier volgt uit de
-- materiaallijst (material_items); supplier_id hier = enkel als kantoor er zelf een koos.
CREATE TABLE IF NOT EXISTS reorder_requests (
  id               SERIAL PRIMARY KEY,
  material_item_id INTEGER REFERENCES material_items(id) ON DELETE SET NULL,
  description      TEXT NOT NULL,             -- omschrijving zoals gemeld (of naam uit de materiaallijst)
  quantity         TEXT,
  note             TEXT,
  supplier_id      INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  status           TEXT NOT NULL DEFAULT 'te_bestellen',  -- te_bestellen | besteld | ontvangen | geannuleerd
  order_ref        TEXT,
  requested_by     TEXT,
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  ordered_by       TEXT,
  ordered_at       TIMESTAMPTZ,
  received_by      TEXT,
  received_at      TIMESTAMPTZ,
  cancelled_by     TEXT,
  cancelled_at     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_reorder_status ON reorder_requests(status);
CREATE INDEX IF NOT EXISTS idx_reorder_item ON reorder_requests(material_item_id);

-- Artikelnummer bij de leverancier en bij de groothandel (bv. "Ref Cebeo"), voor snel/elektronisch bestellen.
ALTER TABLE material_items ADD COLUMN IF NOT EXISTS supplier_ref TEXT;
ALTER TABLE material_items ADD COLUMN IF NOT EXISTS wholesaler_ref TEXT;

-- Uitvoeringsafspraak: voorstel aan de klant (datum/uur, afspraak in de Teamleader-agenda) en
-- bevestiging door de klant (vinkje op de Kanban -> bevestigingsmail).
CREATE TABLE IF NOT EXISTS project_appointments (
  project_id     TEXT PRIMARY KEY,
  install_date   DATE NOT NULL,
  start_time     TIME,
  end_time       TIME,
  event_id       TEXT,
  proposed_at    TIMESTAMPTZ,
  proposed_by    TEXT,
  proposal_count INT NOT NULL DEFAULT 1,
  confirmed_at   TIMESTAMPTZ,
  confirmed_by   TEXT
);

-- Voor wie de uitvoering ingepland is (Teamleader-gebruikers = deelnemers van de agenda-afspraak).
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS user_ids TEXT[];
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS user_names TEXT;

-- Mailmap van de klant in de gedeelde mailbox: Offertes -> Lopende projecten bij een gewonnen deal.
-- status: preview | moved | notfound | ambiguous | error | skipped
CREATE TABLE IF NOT EXISTS mail_folder_moves (
  deal_id     TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  folder_path TEXT,
  detail      TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  moved_at    TIMESTAMPTZ
);

-- Antwoord van de klant op het voorstel (gelezen uit info@): automatisch bevestigd of na te kijken.
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS reply_at TIMESTAMPTZ;
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS reply_from TEXT;
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS reply_text TEXT;
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS reply_status TEXT;

-- Ontbrekend e-mailadres van een uitlening later aangevuld uit Teamleader: wanneer laatst gezocht.
ALTER TABLE loans ADD COLUMN IF NOT EXISTS email_checked_at TIMESTAMPTZ;

-- Twijfelgeval met precies één kandidaat-map: die map (Graph-ID), zodat "Toch verplaatsen" kan.
ALTER TABLE mail_folder_moves ADD COLUMN IF NOT EXISTS candidate_id TEXT;

-- Werfrisicoanalyse (LMRA) uit de app: één per werf/ploeg, bij het project bewaard.
CREATE TABLE IF NOT EXISTS site_assessments (
  id                SERIAL PRIMARY KEY,
  client_id         TEXT NOT NULL UNIQUE,          -- door de app gemaakt: opnieuw versturen = geen dubbel
  project_id        TEXT NOT NULL,
  deal_id           TEXT,
  customer          TEXT,
  project_title     TEXT,
  checklist_version INT NOT NULL DEFAULT 1,
  blocks            JSONB NOT NULL DEFAULT '[]',
  answers           JSONB NOT NULL DEFAULT '[]',   -- [{id, block, text, stop, answer, measure, resolved}] (tekst zoals toen gevraagd)
  result            TEXT NOT NULL,                 -- ok | measures | stop
  team              JSONB NOT NULL DEFAULT '[]',
  signatures        JSONB NOT NULL DEFAULT '[]',   -- [{name, png (data-URL), at}]
  created_by        TEXT,
  performed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  pdf_url           TEXT,
  pdf_error         TEXT,
  note_at           TIMESTAMPTZ,
  note_error        TEXT
);
CREATE INDEX IF NOT EXISTS idx_site_assessments_project ON site_assessments(project_id, performed_at DESC);

-- Keuringen: keuringsdagen (Instellingen) en per project het voorstel aan de klant (formulier met token).
CREATE TABLE IF NOT EXISTS inspection_days (
  day      DATE PRIMARY KEY,
  capacity INT NOT NULL DEFAULT 6,
  note     TEXT
);
CREATE TABLE IF NOT EXISTS inspection_requests (
  project_id    TEXT PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  proposed_day  DATE,
  chosen_day    DATE,
  status        TEXT NOT NULL DEFAULT 'draft',   -- draft | sent | confirmed | review
  sent_at       TIMESTAMPTZ,
  responded_at  TIMESTAMPTZ,
  customer_note TEXT,
  rrn_ok        BOOLEAN NOT NULL DEFAULT FALSE,  -- staat in Teamleader
  ean_ok        BOOLEAN NOT NULL DEFAULT FALSE,
  rrn_pending   TEXT,                            -- enkel tot het in Teamleader staat
  ean_pending   TEXT,
  tl_error      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keuringsdag: voorkeur van de klant, adres/ligging, uur en volgorde in de ronde, mail met het uur.
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS pref_kind TEXT;        -- geen | vm | nm | na | voor | om
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS pref_time TEXT;        -- 'HH:MM' bij na/voor/om
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS office_note TEXT;      -- interne opmerking (bv. klant belde)
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS address_manual BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS geo_error TEXT;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS planned_time TEXT;     -- 'HH:MM'
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS planned_order INT;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS fixed_time BOOLEAN NOT NULL DEFAULT FALSE; -- uur vastgelegd (routevoorstel past het niet aan)
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS time_mailed TEXT;      -- uur dat in de mail stond
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS time_mailed_at TIMESTAMPTZ;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS start_time TEXT;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS slot_minutes INT;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS start_address TEXT;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS start_lat DOUBLE PRECISION;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS start_lng DOUBLE PRECISION;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS return_home BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS planned_at TIMESTAMPTZ;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS round_km NUMERIC;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS round_drive_min INT;
ALTER TABLE inspection_days ADD COLUMN IF NOT EXISTS route_source TEXT;
-- Losse keuring: zonder project, wel altijd aan een klant gekoppeld (project_id = 'los-…').
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS standalone BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS customer_name TEXT;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS customer_tl_id TEXT;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS customer_tl_type TEXT;    -- contact | company
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS description TEXT;         -- wat wordt er gekeurd
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS created_by TEXT;
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS data_reply_at TIMESTAMPTZ; -- laatste antwoord van de klant zonder bruikbaar nummer (stelt de herinnering uit)

-- Leveranciers: rappel bij verstreken leverdatum
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS reminder_email TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_order_ref TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_reminder_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_last_reminder_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS supplier_reminders (
  id          SERIAL PRIMARY KEY,
  supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  project_ids TEXT[] NOT NULL,
  to_email    TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL,          -- sent | failed
  error       TEXT,
  auto        BOOLEAN NOT NULL DEFAULT FALSE,
  author      TEXT,
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_supplier_reminders_sent ON supplier_reminders(sent_at DESC);

-- Openstaande punten (losse eindjes) per project; gegroepeerd per klant (customer_key).
CREATE TABLE IF NOT EXISTS open_points (
  id           BIGSERIAL PRIMARY KEY,
  client_id    TEXT UNIQUE,                     -- app: opnieuw versturen na slecht bereik
  project_id   TEXT NOT NULL,
  deal_id      TEXT,
  customer_key TEXT NOT NULL,                   -- contact:<id> | company:<id> | naam:<klantnaam>
  customer     TEXT,
  text         TEXT NOT NULL,
  material     TEXT,                            -- mee te nemen materiaal
  status       TEXT NOT NULL DEFAULT 'open',    -- open | opgelost | geschrapt
  source       TEXT,                            -- cockpit | app
  attempts     JSONB NOT NULL DEFAULT '[]',     -- [{at, by, note}] bezoeken waarop het niet opgelost raakte
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_by    TEXT,
  closed_at    TIMESTAMPTZ,
  closed_note  TEXT
);
CREATE INDEX IF NOT EXISTS idx_open_points_open ON open_points(customer_key) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_open_points_project ON open_points(project_id);
-- "Volgende keer niet vergeten" op een werkbon = een open punt (ook bij klanten zonder project).
ALTER TABLE open_points ADD COLUMN IF NOT EXISTS work_order_id INTEGER;
ALTER TABLE open_points ALTER COLUMN project_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_open_points_work_order ON open_points(work_order_id) WHERE status = 'open' AND work_order_id IS NOT NULL;
-- Komende afspraken (Teamleader-agenda) bij klanten met openstaande punten.
CREATE TABLE IF NOT EXISTS open_point_visits (
  event_id     TEXT PRIMARY KEY,
  customer_key TEXT NOT NULL,
  starts_at    TIMESTAMPTZ,
  ends_at      TIMESTAMPTZ,
  title        TEXT,
  user_ids     TEXT[] NOT NULL DEFAULT '{}',
  user_names   TEXT,
  desc_hash    TEXT,                            -- welke puntenlijst staat in de beschrijving van de afspraak
  desc_error   TEXT,
  reminded_at  TIMESTAMPTZ,                     -- mail de avond voordien verstuurd
  remind_error TEXT,
  seen_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_open_point_visits_key ON open_point_visits(customer_key);
-- Interventiekaart die automatisch aangemaakt werd voor openstaande punten zonder ingepland bezoek.
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS open_points_key TEXT;

-- Twee soorten in dezelfde tabel: 'werkje' (losse werkjes, als er eens tijd is) en 'interventie' (dringend).
-- Bestaande kaarten (van vóór de opsplitsing) zijn losse werkjes.
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS kind TEXT;
UPDATE interventions SET kind = 'werkje' WHERE kind IS NULL;
-- Soort werk: wie welke losse werkjes/interventies kan uitvoeren (gebruikers van de cockpit/app).
CREATE TABLE IF NOT EXISTS work_types (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  user_ids   INTEGER[] NOT NULL DEFAULT '{}',
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS work_type_id INTEGER REFERENCES work_types(id) ON DELETE SET NULL;

-- Meerdaagse uitvoering: laatste dag (inclusief); NULL = één dag
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS end_date DATE;
-- samen voorgesteld met andere projecten van dezelfde klant (één mail): bevestiging geldt voor de hele groep
ALTER TABLE project_appointments ADD COLUMN IF NOT EXISTS group_id TEXT;
ALTER TABLE project_installations ADD COLUMN IF NOT EXISTS end_date DATE;

-- Planning (agenda): extra teamleden zonder Teamleader-licentie (stagiairs, onderaannemers…)
CREATE TABLE IF NOT EXISTS agenda_members (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  role       TEXT,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by TEXT
);
-- Afspraken enkel in de cockpit (enkel extra teamleden), en verlof van extra teamleden (kind = 'verlof')
CREATE TABLE IF NOT EXISTS agenda_local_events (
  id          SERIAL PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'afspraak',
  title       TEXT NOT NULL,
  description TEXT,
  start_date  DATE NOT NULL,
  end_date    DATE NOT NULL,
  start_time  TEXT NOT NULL,
  end_time    TEXT NOT NULL,
  member_ids  INTEGER[] NOT NULL DEFAULT '{}',
  customer    JSONB,
  deal_id     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  TEXT,
  updated_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_agenda_local_events_dates ON agenda_local_events(start_date, end_date);
-- Extra teamleden die meegaan op een Teamleader-afspraak
CREATE TABLE IF NOT EXISTS agenda_event_extras (
  tl_event_id TEXT NOT NULL,
  member_id   INTEGER NOT NULL REFERENCES agenda_members(id) ON DELETE CASCADE,
  PRIMARY KEY (tl_event_id, member_id)
);
-- Cockpitgebruikers zonder Teamleader-account komen automatisch als extra teamlid in de Planning
ALTER TABLE agenda_members ADD COLUMN IF NOT EXISTS user_id INTEGER UNIQUE REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE agenda_members ADD COLUMN IF NOT EXISTS removed BOOLEAN NOT NULL DEFAULT FALSE;
-- Vaste werkdagen van een extra teamlid (0 = maandag … 6 = zondag); NULL = maandag t/m vrijdag
ALTER TABLE agenda_members ADD COLUMN IF NOT EXISTS work_days INTEGER[];

-- Facturatie uitstellen (bv. klant wacht op goedkeuring van een lening): geen factuur tot die datum,
-- daarna een herinnering aan wie het uitstel ingaf.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS invoice_hold_until DATE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS invoice_hold_reason TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS invoice_hold_by TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS invoice_hold_email TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS invoice_hold_reminded_at TIMESTAMPTZ;

-- Offerte-opvolging via een bezoek uit de agenda: voorstel geregistreerd of weggeklikt (komt niet terug)
CREATE TABLE IF NOT EXISTS quote_visit_handled (
  event_id   TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('registered','dismissed')),
  deal_ids   TEXT[] NOT NULL DEFAULT '{}',
  author     TEXT,
  handled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Te bestellen: wanneer de bestelling ongeveer verwacht wordt
ALTER TABLE reorder_requests ADD COLUMN IF NOT EXISTS expected_date DATE;

-- Te bestellen: rappel naar de leverancier als de verwachte leverdatum verstreken is
ALTER TABLE reorder_requests ADD COLUMN IF NOT EXISTS reminder_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reorder_requests ADD COLUMN IF NOT EXISTS last_reminder_at TIMESTAMPTZ;
ALTER TABLE supplier_reminders ADD COLUMN IF NOT EXISTS reorder_ids INTEGER[];

-- Werfrisicoanalyse: herinnering als er 2 uur na de start van een ingeplande uitvoering nog geen analyse is
CREATE TABLE IF NOT EXISTS lmra_reminders (
  project_id TEXT NOT NULL,
  day        DATE NOT NULL,
  to_email   TEXT,
  status     TEXT NOT NULL,           -- sent | failed | no_recipient | done
  error      TEXT,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, day)
);

-- Offerte-opvolging: klant (Teamleader contact/bedrijf) per opgevolgde deal, om een bestelling via
-- een nieuwe deal van dezelfde klant ook als "besteld na opvolging" te tellen.
CREATE TABLE IF NOT EXISTS quote_deal_customers (
  deal_id        TEXT PRIMARY KEY,
  customer_tl_id TEXT NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_quote_deal_customers_cust ON quote_deal_customers(customer_tl_id);
ALTER TABLE quote_deal_customers ADD COLUMN IF NOT EXISTS customer_name TEXT;

-- Telefonie: telefoonnummers van Teamleader-klanten (contacten + bedrijven), zodat een inkomende
-- oproep meteen aan de juiste klant gekoppeld kan worden. phone_key = cijfers in E.164 zonder "+".
CREATE TABLE IF NOT EXISTS customer_phones (
  customer_type TEXT NOT NULL,          -- contact | company
  customer_id   TEXT NOT NULL,
  phone_key     TEXT NOT NULL,
  customer_name TEXT,
  web_url       TEXT,
  seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_type, customer_id, phone_key)
);
CREATE INDEX IF NOT EXISTS idx_customer_phones_key ON customer_phones(phone_key);
CREATE TABLE IF NOT EXISTS customer_phones_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  full_at     TIMESTAMPTZ,              -- start van de laatste geslaagde volledige ronde
  partial_at  TIMESTAMPTZ               -- start van de laatste geslaagde ronde "enkel gewijzigd"
);

-- Teamleader-project zonder herkende fasen (oud sjabloon) dat met de hand op de Kanban gezet is:
-- de fasen worden voortaan in de cockpit beheerd.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS cockpit_placed BOOLEAN NOT NULL DEFAULT FALSE;

-- Bijkomende kostprijs per deal, ingegeven in de cockpit: een aanvaarde offerte kan in Teamleader niet
-- meer aangepast worden zonder de handtekening te verliezen. Wordt opgeteld bij de kostprijs van de offerte.
CREATE TABLE IF NOT EXISTS deal_extra_cost (
  deal_id    TEXT PRIMARY KEY,
  amount     NUMERIC NOT NULL,
  note       TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Planning: bevestigingsmail en WhatsApp-herinnering (de avond ervoor) per afspraak
CREATE TABLE IF NOT EXISTS appointment_notices (
  event_id    TEXT PRIMARY KEY,
  customer    JSONB,
  deal_id     TEXT,
  title       TEXT,
  date        DATE NOT NULL,
  start_time  TEXT,
  end_time    TEXT,
  mail_to     TEXT,
  mail_at     TIMESTAMPTZ,
  mail_error  TEXT,
  wa_wanted   BOOLEAN NOT NULL DEFAULT FALSE,
  wa_to       TEXT,
  wa_status   TEXT,          -- NULL = gepland | sent | failed | skipped
  wa_at       TIMESTAMPTZ,
  wa_error    TEXT,
  author      TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_appointment_notices_wa ON appointment_notices(date) WHERE wa_wanted AND wa_status IS NULL;
-- voornaam van wie langskomt (voor {technieker} in de WhatsApp-herinnering)
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS who_names TEXT;
-- uitnodiging (voorstel "past dit?") vanuit de Planning: wacht op bevestiging van de klant
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS end_date DATE;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS invite_at TIMESTAMPTZ;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS confirmed_by TEXT;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS reply_at TIMESTAMPTZ;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS reply_from TEXT;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS reply_text TEXT;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS reply_status TEXT;
-- tijdstip dat met de klant vastligt ("2026-12-16|08:00"); wijkt de afspraak daarvan af, dan is ze niet meer bevestigd
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS agreed_for TEXT;
ALTER TABLE appointment_notices ADD COLUMN IF NOT EXISTS agreed_at TIMESTAMPTZ;
UPDATE appointment_notices
   SET agreed_for = to_char(date, 'YYYY-MM-DD') || '|' || COALESCE(lpad(start_time, 5, '0'), ''), agreed_at = COALESCE(confirmed_at, mail_at)
 WHERE agreed_for IS NULL
   AND ((invite_at IS NOT NULL AND confirmed_at IS NOT NULL) OR (invite_at IS NULL AND mail_at IS NOT NULL AND updated_at <= mail_at));

-- Deal in Teamleader terug op open/verloren gezet (bv. nieuwe offerte nodig): uit alle actieve
-- lijsten, project blijft bewaard (gearchiveerd). Wordt gewist zodra de deal opnieuw gewonnen is.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS reopened_at TIMESTAMPTZ;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS reopened_status TEXT;

-- Offerte-mailreeks (vervangt de MailCamp-funnel): 3 opvolgmails na "Offerte verzonden", stopt bij
-- gewonnen/verloren, antwoord van de klant of handmatig. Eén rij per deal.
CREATE TABLE IF NOT EXISTS quote_funnel (
  deal_id       TEXT PRIMARY KEY,
  funnel_key    TEXT,                    -- keuzewaarde van het dealveld, bv. lucht-water, thuisbatterij, zonnepanelen
  status        TEXT NOT NULL,           -- baseline | nomatch | active | done | stopped | failed
  deal_title    TEXT,
  customer_name TEXT,
  to_email      TEXT,
  enrolled_at   TIMESTAMPTZ,
  next_step     INTEGER NOT NULL DEFAULT 1,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  stop_reason   TEXT,
  stopped_at    TIMESTAMPTZ,
  stopped_by    TEXT,
  checked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_quote_funnel_active ON quote_funnel(status) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS quote_funnel_mails (
  id         SERIAL PRIMARY KEY,
  deal_id    TEXT NOT NULL,
  funnel_key TEXT,
  step       INTEGER NOT NULL,
  to_email   TEXT,
  subject    TEXT,
  status     TEXT NOT NULL,              -- sent | failed
  error      TEXT,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_quote_funnel_mails_deal ON quote_funnel_mails(deal_id, sent_at);

-- Interventies uitgewerkt (dec 2026): binnenkomst, installatie, facturatie, planning, werkbon, klantmails, alarm.
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS customer_email TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS source TEXT;                 -- telefoon | mail | cockpit
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS source_message_id TEXT;      -- mail in info@ (Graph-ID)
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS project_id TEXT;             -- installatie (project van de klant)
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS device_brand TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS device_model TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS device_serial TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS install_date DATE;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS billing TEXT NOT NULL DEFAULT 'te_bepalen'; -- te_bepalen | garantie | betalend | regie (via regieproject gefactureerd)
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS event_id TEXT;               -- afspraak in de Planning
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS planned_start TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS planned_end TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS assigned_names TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS workorder JSONB;             -- werkbon {text, hours, travel, materials[], followUp, signatureName, signaturePng, by, at}
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS received_mail_at TIMESTAMPTZ;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS report_mail_at TIMESTAMPTZ;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS invoice_id TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS invoice_state TEXT;          -- bezig | gemaakt | fout
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS invoice_error TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS invoice_by TEXT;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS invoice_at TIMESTAMPTZ;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS alert_sent_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_interventions_source_msg ON interventions(source_message_id) WHERE source_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_interventions_event ON interventions(event_id) WHERE event_id IS NOT NULL;

-- Tickets (service@/support@ -> cockpit, dec 2026). Teamleader-tickets lopen uit in Teamleader.
CREATE TABLE IF NOT EXISTS ticket_counters (year INT PRIMARY KEY, n INT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS tickets (
  id                 SERIAL PRIMARY KEY,
  number             TEXT NOT NULL UNIQUE,           -- T-2026-0001
  subject            TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'open',   -- open | wacht_klant | wacht_partij | gesloten
  priority           TEXT NOT NULL DEFAULT 'normaal',-- normaal | dringend
  source             TEXT,                           -- mail | telefoon | cockpit
  customer_type      TEXT,
  customer_id        TEXT,
  customer_name      TEXT,
  customer_email     TEXT,
  customer_phone     TEXT,
  assignee_id        INTEGER,
  assignee_name      TEXT,
  assigned_at        TIMESTAMPTZ,
  assigned_by        TEXT,
  waiting_since      TIMESTAMPTZ,                    -- vraag aan de klant gesteld
  customer_reminded_at TIMESTAMPTZ,
  closed_at          TIMESTAMPTZ,
  closed_reason      TEXT,
  closed_by          TEXT,
  last_in_at         TIMESTAMPTZ,
  last_out_at        TIMESTAMPTZ,
  unread             BOOLEAN NOT NULL DEFAULT TRUE,  -- nieuw bericht dat nog niemand bekeek
  created_by         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_email ON tickets(lower(customer_email));
CREATE TABLE IF NOT EXISTS ticket_parties (
  id               SERIAL PRIMARY KEY,
  ticket_id        INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL DEFAULT 'leverancier', -- leverancier | groothandel | andere
  supplier_id      INTEGER,
  name             TEXT NOT NULL,
  email            TEXT NOT NULL,
  waiting          BOOLEAN NOT NULL DEFAULT FALSE,
  waiting_since    TIMESTAMPTZ,
  last_question    TEXT,
  reminder_count   INTEGER NOT NULL DEFAULT 0,
  last_reminder_at TIMESTAMPTZ,
  gave_up_at       TIMESTAMPTZ,                       -- max. rappels bereikt zonder antwoord
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ticket_id, email)
);
CREATE TABLE IF NOT EXISTS ticket_messages (
  id                 SERIAL PRIMARY KEY,
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL,          -- mail_in | mail_out | note | system
  party              TEXT,                   -- klant | partij | intern | andere
  party_id           INTEGER,
  from_email         TEXT,
  from_name          TEXT,
  to_emails          TEXT,
  subject            TEXT,
  body               TEXT,
  attachments        JSONB,
  graph_id           TEXT,
  internet_message_id TEXT,
  author             TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages(ticket_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_messages_imid ON ticket_messages(internet_message_id) WHERE internet_message_id IS NOT NULL;
ALTER TABLE interventions ADD COLUMN IF NOT EXISTS ticket_id INTEGER;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS forwarded_notice_at TIMESTAMPTZ;
-- samengevoegde tickets (klant maakte 2x een ticket): het oude ticket verwijst naar het ticket waarin het opging
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS merged_into_id INTEGER;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS merged_at TIMESTAMPTZ;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS merged_by TEXT;

-- Werkbonnen (dec 2026): één overzicht, uit interventies én uit afspraken in de Planning. PDF per werkbon.
-- Werkbonnen in Teamleader worden niet meer gebruikt.
CREATE TABLE IF NOT EXISTS work_orders (
  id               SERIAL PRIMARY KEY,
  source           TEXT NOT NULL,                  -- interventie | planning
  intervention_id  BIGINT REFERENCES interventions(id) ON DELETE SET NULL,
  event_id         TEXT,                           -- afspraak in de Planning (Teamleader-id of L<nummer>)
  work_date        DATE NOT NULL,
  start_time       TEXT,
  end_time         TEXT,
  customer_name    TEXT,
  customer_type    TEXT,
  customer_id      TEXT,
  customer_email   TEXT,
  customer_address TEXT,
  deal_id          TEXT,
  project_id       TEXT,
  title            TEXT,
  text             TEXT NOT NULL,
  hours            NUMERIC(6,2) NOT NULL DEFAULT 0,
  travel           BOOLEAN NOT NULL DEFAULT FALSE,
  materials        JSONB NOT NULL DEFAULT '[]',
  follow_up        BOOLEAN NOT NULL DEFAULT FALSE,
  technicians      TEXT,
  signature_name   TEXT,
  signature_png    TEXT,
  legacy_key       TEXT UNIQUE,                    -- interventie: iv-<id>-<tijdstip> (geen dubbels)
  created_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by       TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_event ON work_orders(event_id) WHERE source = 'planning';
CREATE INDEX IF NOT EXISTS idx_work_orders_date ON work_orders(work_date DESC);
CREATE INDEX IF NOT EXISTS idx_work_orders_iv ON work_orders(intervention_id);
CREATE INDEX IF NOT EXISTS idx_work_orders_event_any ON work_orders(event_id);
-- bestaande werkbonnen van interventies overnemen (eenmalig; legacy_key voorkomt dubbels)
INSERT INTO work_orders (source, intervention_id, event_id, work_date, start_time, end_time, customer_name, customer_type, customer_id, customer_email,
  customer_address, project_id, title, text, hours, travel, materials, follow_up, technicians, signature_name, signature_png, legacy_key, created_by, created_at, updated_by, updated_at)
SELECT 'interventie', i.id, i.event_id,
       COALESCE((((i.workorder->>'at')::timestamptz) AT TIME ZONE 'Europe/Brussels')::date, i.planned_date, CURRENT_DATE),
       i.planned_start, i.planned_end, i.customer_name, i.customer_type, i.customer_id, i.customer_email, i.customer_address, i.project_id,
       left(i.description, 200), i.workorder->>'text', COALESCE((i.workorder->>'hours')::numeric, 0), COALESCE((i.workorder->>'travel')::boolean, FALSE),
       COALESCE(i.workorder->'materials', '[]'::jsonb), COALESCE((i.workorder->>'followUp')::boolean, FALSE), i.assigned_names,
       i.workorder->>'signatureName', i.workorder->>'signaturePng', 'iv-' || i.id || '-' || COALESCE(i.workorder->>'at', ''),
       i.workorder->>'by', COALESCE((i.workorder->>'at')::timestamptz, now()), i.workorder->>'by', COALESCE((i.workorder->>'at')::timestamptz, now())
  FROM interventions i
 WHERE i.workorder IS NOT NULL AND COALESCE(i.workorder->>'text', '') <> ''
ON CONFLICT (legacy_key) DO NOTHING;

-- Materiaalfiche (A5 op het geleverde materiaal in het magazijn): elke afdruk gelogd.
CREATE TABLE IF NOT EXISTS material_fiche_prints (
  id          SERIAL PRIMARY KEY,
  project_id  TEXT NOT NULL,
  printed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  printed_by  TEXT
);
CREATE INDEX IF NOT EXISTS idx_material_fiche_prints_project ON material_fiche_prints(project_id);

-- Leveringsmails van leveranciers (uit de meegelezen mailbox): automatisch of manueel aan een project gekoppeld.
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS mail_domains TEXT;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_status TEXT;          -- verzonden | klaar | geleverd (volgens leverancier)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS delivery_tracking_url TEXT;
CREATE TABLE IF NOT EXISTS delivery_mails (
  id              SERIAL PRIMARY KEY,
  message_key     TEXT NOT NULL UNIQUE,
  graph_id        TEXT,
  web_link        TEXT,
  received_at     TIMESTAMPTZ,
  from_address    TEXT,
  from_name       TEXT,
  subject         TEXT,
  supplier_id     INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  status          TEXT,
  delivery_date   DATE,
  date_source     TEXT,
  tracking_url    TEXT,
  shipment_no     TEXT,
  order_no        TEXT,
  refs            JSONB NOT NULL DEFAULT '[]',
  attachments     JSONB NOT NULL DEFAULT '[]',
  candidates      JSONB NOT NULL DEFAULT '[]',
  state           TEXT NOT NULL DEFAULT 'pending',   -- linked | pending | ignored | unknown_supplier
  project_id      TEXT,
  linked_by       TEXT,
  linked_at       TIMESTAMPTZ,
  doc_url         TEXT,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE delivery_mails ADD COLUMN IF NOT EXISTS mailbox TEXT;
ALTER TABLE delivery_mails ADD COLUMN IF NOT EXISTS attachments_checked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_mails ADD COLUMN IF NOT EXISTS attachments_found BOOLEAN NOT NULL DEFAULT FALSE; -- ook gezocht in andere mailmappen
-- leesbevestiging of "bekijk online" uit een mail is geen track & trace
UPDATE delivery_mails SET tracking_url = NULL WHERE tracking_url ~* '/mail/(tracking/open|view)';
UPDATE projects SET delivery_tracking_url = NULL WHERE delivery_tracking_url ~* '/mail/(tracking/open|view)';
CREATE INDEX IF NOT EXISTS idx_delivery_mails_state ON delivery_mails(state);
CREATE INDEX IF NOT EXISTS idx_delivery_mails_project ON delivery_mails(project_id);

-- Verhuis NAS -> SharePoint: klantmappen van de NAS en hun koppeling aan een project.
CREATE TABLE IF NOT EXISTS nas_folders (
  id                SERIAL PRIMARY KEY,
  source            TEXT NOT NULL,            -- projecten (W:) | offertes (Y:)
  path              TEXT NOT NULL,            -- relatief, bv. PV\Bjorn Van Riet
  category          TEXT,
  name              TEXT NOT NULL,
  files             INTEGER NOT NULL DEFAULT 0,
  bytes             BIGINT NOT NULL DEFAULT 0,
  candidates        JSONB NOT NULL DEFAULT '[]',
  auto_project_id   TEXT,
  decision          TEXT,                     -- chosen | skip
  chosen_project_id TEXT,
  decided_by        TEXT,
  decided_at        TIMESTAMPTZ,
  imported_by       TEXT,
  imported_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  copied_at         TIMESTAMPTZ,
  sorted_at         TIMESTAMPTZ,
  sort_result       JSONB,
  UNIQUE (source, path)
);

-- NAS-map rechtstreeks onder een klant (geen of geen duidelijk project)
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS auto_customer TEXT;
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS target_customer TEXT;
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS target_name TEXT;      -- mapnaam onder de klant, vast vanaf het kopieerplan
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS auto_new BOOLEAN NOT NULL DEFAULT FALSE;  -- klant staat niet in de cockpit: nieuwe klantmap
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS finished BOOLEAN NOT NULL DEFAULT FALSE;  -- uit "Afgewerkte projecten"
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS last_at DATE;          -- jongste bestand in de map
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS name_checked_at TIMESTAMPTZ;  -- klantnaam vergeleken met Teamleader (documents/nasNames.js)
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS name_before TEXT;             -- klantmap vóór die aanpassing
ALTER TABLE nas_folders ADD COLUMN IF NOT EXISTS name_tl TEXT;                 -- schrijfwijze in Teamleader als de map netter heet ("DE SMET JAN" -> "Jan De Smet")
-- Namen van alle Teamleader-klanten (ook zonder telefoonnummer), om klantmappen mee te vergelijken.
CREATE TABLE IF NOT EXISTS tl_customer_names (
  customer_type TEXT NOT NULL,
  customer_id   TEXT NOT NULL,
  name          TEXT NOT NULL,
  city          TEXT,
  seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_type, customer_id)
);

-- Voorraad: grote stukken die op voorraad gekocht worden (goede prijs) en later aan bestellingen toegewezen.
-- Een aankoop = één partij (aantal x aankoopprijs). Toewijzingen nemen stukken uit een partij (oudste eerst).
-- Gereserveerd wordt "verbruikt" zodra het project in Uitvoering afgewerkt (of later / afgesloten) staat.
ALTER TABLE material_items ADD COLUMN IF NOT EXISTS tl_product_id TEXT;      -- Teamleader-artikel (offertelijnen herkennen)
ALTER TABLE material_items ADD COLUMN IF NOT EXISTS match_terms TEXT;        -- extra herkenningsteksten, één per lijn
CREATE TABLE IF NOT EXISTS stock_purchases (
  id               SERIAL PRIMARY KEY,
  material_item_id INTEGER NOT NULL REFERENCES material_items(id) ON DELETE RESTRICT,
  supplier_id      INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  quantity         NUMERIC(10,2) NOT NULL CHECK (quantity > 0),
  unit_price       NUMERIC(12,2),
  purchased_on     DATE NOT NULL DEFAULT current_date,
  status           TEXT NOT NULL DEFAULT 'besteld',   -- besteld | binnen | geannuleerd
  order_ref        TEXT,
  note             TEXT,
  received_at      TIMESTAMPTZ,
  received_by      TEXT,
  cancelled_at     TIMESTAMPTZ,
  cancelled_by     TEXT,
  created_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stock_purchases_item ON stock_purchases(material_item_id);
CREATE TABLE IF NOT EXISTS stock_allocations (
  id               SERIAL PRIMARY KEY,
  purchase_id      INTEGER NOT NULL REFERENCES stock_purchases(id) ON DELETE RESTRICT,
  project_id       TEXT NOT NULL,
  quantity         NUMERIC(10,2) NOT NULL CHECK (quantity > 0),
  quote_unit_cost  NUMERIC(12,2),                     -- kostprijs per stuk in de offerte (voor het voorraadvoordeel)
  note             TEXT,
  created_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stock_allocations_project ON stock_allocations(project_id);
CREATE INDEX IF NOT EXISTS idx_stock_allocations_purchase ON stock_allocations(purchase_id);
CREATE TABLE IF NOT EXISTS stock_adjustments (
  id               SERIAL PRIMARY KEY,
  purchase_id      INTEGER NOT NULL REFERENCES stock_purchases(id) ON DELETE CASCADE,
  quantity         NUMERIC(10,2) NOT NULL,            -- negatief = weg (breuk, zoek), positief = teruggevonden
  reason           TEXT NOT NULL,
  created_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stock_adjustments_purchase ON stock_adjustments(purchase_id);

-- Losse bestellingen: mini-projecten zonder deal/offerte (artikels + regiewerk) die gefactureerd moeten worden.
CREATE TABLE IF NOT EXISTS loose_orders (
  id              SERIAL PRIMARY KEY,
  number          TEXT NOT NULL UNIQUE,              -- LB-2026-001
  customer_type   TEXT,                              -- contact | company (Teamleader)
  customer_id     TEXT,
  customer_name   TEXT NOT NULL,
  title           TEXT NOT NULL,
  note            TEXT,
  vat_rate        NUMERIC(5,4),                      -- 0.06 | 0.21 ...
  vat_source      TEXT,                              -- waar het tarief vandaan komt (bv. factuur 2026/0123)
  status          TEXT NOT NULL DEFAULT 'open',      -- open | klaar | gefactureerd | geannuleerd
  ready_at        TIMESTAMPTZ,
  ready_by        TEXT,
  invoice_id      TEXT,
  invoice_state   TEXT,                              -- bezig | gemaakt | fout
  invoice_error   TEXT,
  invoiced_at     TIMESTAMPTZ,
  invoiced_by     TEXT,
  cancelled_reason TEXT,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_loose_orders_status ON loose_orders(status);
CREATE TABLE IF NOT EXISTS loose_order_lines (
  id              SERIAL PRIMARY KEY,
  order_id        INTEGER NOT NULL REFERENCES loose_orders(id) ON DELETE CASCADE,
  position        INTEGER NOT NULL DEFAULT 0,
  kind            TEXT NOT NULL DEFAULT 'artikel',   -- artikel | regie
  product_id      TEXT,                              -- Teamleader-artikel (optioneel)
  description     TEXT NOT NULL,
  quantity        NUMERIC(10,2) NOT NULL DEFAULT 1,
  unit_price      NUMERIC(12,2)
);
CREATE INDEX IF NOT EXISTS idx_loose_order_lines_order ON loose_order_lines(order_id);
-- losse bestelling vanuit een ticket: samen met de (betalende) interventie van dat ticket gefactureerd
ALTER TABLE loose_orders ADD COLUMN IF NOT EXISTS ticket_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_loose_orders_ticket ON loose_orders(ticket_id);

-- Retours naar leveranciers: aanmaken, etiket met barcode, ophaling/retourbon, creditnota of vervangtoestel.
CREATE TABLE IF NOT EXISTS supplier_returns (
  id                       SERIAL PRIMARY KEY,
  ref                      TEXT UNIQUE,                        -- RET-2026-0001 (eigen referentie, barcode op het etiket)
  supplier_id              INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  supplier_name            TEXT NOT NULL,
  item                     TEXT NOT NULL,
  article_no               TEXT,
  quantity                 NUMERIC(10,2) NOT NULL DEFAULT 1,
  serial                   TEXT,
  reason_type              TEXT NOT NULL DEFAULT 'defect',     -- defect | verkeerd | teveel | beschadigd | andere
  reason                   TEXT,
  desired_outcome          TEXT NOT NULL DEFAULT 'onbekend',   -- creditnota | vervanging | onbekend
  order_ref                TEXT,                               -- bestel-/leverings-/factuurnr. oorspronkelijke levering
  customer                 TEXT,                               -- klant of project (optioneel)
  note                     TEXT,
  status                   TEXT NOT NULL DEFAULT 'aangemaakt', -- aangemaakt | aangemeld | opgehaald | afgehandeld | geannuleerd
  supplier_rma             TEXT,                               -- retournummer van de leverancier
  pickup_planned_on        DATE,
  carrier                  TEXT,
  return_note_no           TEXT,                               -- nummer van de retourbon
  outcome                  TEXT,                               -- creditnota | vervanging | geweigerd
  credit_note_no           TEXT,
  credit_amount            NUMERIC(12,2),
  credit_date              DATE,
  replacement_delivered_on DATE,
  replacement_serial       TEXT,
  outcome_note             TEXT,
  created_by               TEXT,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  announced_at             TIMESTAMPTZ,
  picked_up_at             TIMESTAMPTZ,
  closed_at                TIMESTAMPTZ,
  cancelled_at             TIMESTAMPTZ,
  reminder_count           INTEGER NOT NULL DEFAULT 0,
  last_reminder_at         TIMESTAMPTZ,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_supplier_returns_status ON supplier_returns(status);
CREATE INDEX IF NOT EXISTS idx_supplier_returns_rma ON supplier_returns(upper(supplier_rma));
CREATE TABLE IF NOT EXISTS supplier_return_events (
  id        SERIAL PRIMARY KEY,
  return_id INTEGER NOT NULL REFERENCES supplier_returns(id) ON DELETE CASCADE,
  event     TEXT NOT NULL,
  detail    TEXT,
  author    TEXT,
  at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_supplier_return_events_return ON supplier_return_events(return_id);

-- Soort afspraak in de Planning (bezoek = bezoeksverslag, werk = werkbon + LMRA, taak = niets).
-- Enkel als iemand de automatische soort overschrijft; anders wordt ze afgeleid.
CREATE TABLE IF NOT EXISTS agenda_event_types (
  event_id   TEXT PRIMARY KEY,                       -- Teamleader-id of L<nummer>
  visit_type TEXT NOT NULL CHECK (visit_type IN ('bezoek','werk','taak')),
  set_by     TEXT,
  set_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Taak in de Planning klaar (of terug open) gezet in de cockpit/app; gaat voor op de status uit Teamleader.
CREATE TABLE IF NOT EXISTS agenda_event_done (
  event_id TEXT PRIMARY KEY,                         -- Teamleader-id of L<nummer>
  done     BOOLEAN NOT NULL,
  set_by   TEXT,
  set_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Bezoeksverslag bij een afspraak van soort "bezoek" (sjabloon per doel, aanpasbaar in Instellingen).
CREATE TABLE IF NOT EXISTS visit_reports (
  id             SERIAL PRIMARY KEY,
  event_id       TEXT NOT NULL UNIQUE,
  template_key   TEXT NOT NULL,
  template_label TEXT,
  fields         JSONB NOT NULL DEFAULT '[]',        -- [{id, label, type, value}] zoals toen gevraagd
  summary        TEXT,
  work_date      DATE NOT NULL,
  start_time     TEXT,
  end_time       TEXT,
  title          TEXT,
  customer_name  TEXT,
  customer_type  TEXT,
  customer_id    TEXT,
  deal_id        TEXT,
  project_id     TEXT,
  technicians    TEXT,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  note_at        TIMESTAMPTZ,                         -- notitie op de deal in Teamleader
  note_error     TEXT,
  followup_at    TIMESTAMPTZ                          -- geregistreerd als offerte-opvolging
);
CREATE INDEX IF NOT EXISTS idx_visit_reports_date ON visit_reports(work_date DESC);

-- Herinnering 's avonds: verplicht verslag (bezoeksverslag of werkbon) nog niet gemaakt.
CREATE TABLE IF NOT EXISTS report_reminders (
  event_id TEXT NOT NULL,
  day      DATE NOT NULL,
  to_email TEXT NOT NULL,
  status   TEXT NOT NULL DEFAULT 'sent',
  error    TEXT,
  sent_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, day, to_email)
);
ALTER TABLE report_reminders ADD COLUMN IF NOT EXISTS cc BOOLEAN NOT NULL DEFAULT FALSE; -- tweede herinnering, met Steven in cc

-- LMRA ook bij een afspraak zonder project (bv. interventie); koppeling met de afspraak.
ALTER TABLE site_assessments ALTER COLUMN project_id DROP NOT NULL;
ALTER TABLE site_assessments ADD COLUMN IF NOT EXISTS event_id TEXT;
CREATE INDEX IF NOT EXISTS idx_site_assessments_event ON site_assessments(event_id) WHERE event_id IS NOT NULL;

-- uitleningen: waar het uitgeleende vandaan komt (bv. bestelwagen Arne), zodat het terug op zijn plaats komt
ALTER TABLE loans ADD COLUMN IF NOT EXISTS taken_from TEXT;

-- foto's die in de app genomen worden bij een afspraak, vóór het bezoeksverslag of de werkbon bestaat;
-- bij het bewaren van het verslag/de werkbon verhuizen ze daarheen (photos.kind/entity_id)
CREATE TABLE IF NOT EXISTS event_photo_sets (
  id            SERIAL PRIMARY KEY,
  event_id      TEXT NOT NULL UNIQUE,
  title         TEXT,
  customer_name TEXT,
  event_date    DATE,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Mailingcampagnes naar bestaande klanten (dec 2026): doelgroep via Teamleader-tags, uitschrijflink, tagvoorstellen.
CREATE TABLE IF NOT EXISTS mailing_campaigns (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  subject     TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  tags        JSONB NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL DEFAULT 'draft',   -- draft | sending | paused | done | cancelled
  created_by  TEXT,
  updated_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at  TIMESTAMPTZ,
  started_by  TEXT,
  finished_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS mailing_recipients (
  id              SERIAL PRIMARY KEY,
  campaign_id     INTEGER NOT NULL REFERENCES mailing_campaigns(id) ON DELETE CASCADE,
  customer_type   TEXT,
  customer_id     TEXT,
  name            TEXT,
  email           TEXT NOT NULL,
  aanspreking     TEXT,
  voornaam        TEXT,
  token           TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'pending',   -- pending | sent | failed | skipped
  attempts        INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  sent_at         TIMESTAMPTZ,
  unsubscribed_at TIMESTAMPTZ,
  UNIQUE (campaign_id, email)
);
CREATE INDEX IF NOT EXISTS idx_mailing_recipients_pending ON mailing_recipients(campaign_id) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS mailing_unsubscribes (
  email         TEXT PRIMARY KEY,                    -- kleine letters
  customer_type TEXT,
  customer_id   TEXT,
  campaign_id   INTEGER,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  tl_done       BOOLEAN NOT NULL DEFAULT FALSE,      -- marketing_mails_consent in Teamleader op false gezet
  tl_error      TEXT
);
CREATE TABLE IF NOT EXISTS mailing_tag_proposals (
  id            SERIAL PRIMARY KEY,
  customer_type TEXT NOT NULL,
  customer_id   TEXT NOT NULL,
  name          TEXT,
  tag           TEXT NOT NULL,
  reason        TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',     -- pending | applied | ignored | failed
  error         TEXT,
  decided_at    TIMESTAMPTZ,
  decided_by    TEXT,
  UNIQUE (customer_type, customer_id, tag)
);
-- Automatisch taggen bij gewonnen deals (dec 2026): per deal één keer, met resultaat.
CREATE TABLE IF NOT EXISTS mailing_auto_tagged (
  deal_id  TEXT PRIMARY KEY,
  title    TEXT,
  customer TEXT,
  tags     JSONB NOT NULL DEFAULT '[]',   -- toegevoegde tags
  result   TEXT NOT NULL,                 -- tagged | nothing | doubt | error
  note     TEXT,
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Leveradres per project (dec 2026). Teamleader kent per klant maar één leveradres en neemt dat over op de
-- factuur; de cockpit zet het juiste adres op de klantfiche vlak voor ze een conceptfactuur maakt.
CREATE TABLE IF NOT EXISTS project_delivery_addresses (
  project_id    TEXT PRIMARY KEY,
  same_as_customer BOOLEAN NOT NULL DEFAULT FALSE,  -- leveradres = facturatieadres (klantadres)
  line_1        TEXT,
  postal_code   TEXT,
  city          TEXT,
  country       TEXT,
  customer_type TEXT,                               -- ingevuld zodra het adres op de klantfiche gezet werd
  customer_id   TEXT,
  applied_at    TIMESTAMPTZ,
  updated_by    TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_project_delivery_customer ON project_delivery_addresses(customer_id);

-- Keuringsverslagen: pdf in het klantdossier (SharePoint), gegevens voor de aanmelding bij Fluvius.
-- Het rijksregisternummer staat hier bewust NIET bij (enkel in Teamleader).
CREATE TABLE IF NOT EXISTS inspection_reports (
  id                 BIGSERIAL PRIMARY KEY,
  project_id         TEXT NOT NULL,                 -- project of losse keuring ('los-…')
  file_name          TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  web_url            TEXT,
  schema_item_id     TEXT,                          -- eendraadschema apart (Fluvius vraagt het als aparte bijlage)
  report_number      TEXT,
  inspection_date    DATE,
  valid_until        DATE,
  result             TEXT,                          -- conform | niet-conform | NULL (niet herkend)
  organism           TEXT,
  organism_vat       TEXT,
  ean                TEXT,
  kind               TEXT NOT NULL DEFAULT 'ander', -- laad | pv | bat | ander
  brand              TEXT,
  model              TEXT,
  serial             TEXT,
  plate_kw           NUMERIC,                       -- typeplaatje, enkel ter info
  power_kva          NUMERIC,                       -- werkelijk vermogen voor de aanmelding
  commissioning_date DATE,
  fluvius_status     TEXT NOT NULL DEFAULT 'todo',  -- todo | done | nvt
  fluvius_at         TIMESTAMPTZ,
  fluvius_by         TEXT,
  fluvius_ref        TEXT,
  created_by         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inspection_reports_project ON inspection_reports(project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inspection_reports_number ON inspection_reports(report_number) WHERE report_number IS NOT NULL;
-- EAN op het verslag vergeleken met de klantfiche: ok | diff | NULL (niet te vergelijken)
ALTER TABLE inspection_reports ADD COLUMN IF NOT EXISTS ean_check TEXT;
ALTER TABLE inspection_reports ADD COLUMN IF NOT EXISTS ean_tl TEXT;            -- afwijkende EAN in Teamleader
ALTER TABLE inspection_requests ADD COLUMN IF NOT EXISTS rrn_issue TEXT;        -- antwoord van de klant dat nagekeken moet worden (nooit het nummer zelf)
-- Verslagen uit de mailmap "Nog te verwerken keuringen"
CREATE TABLE IF NOT EXISTS inspection_report_mails (
  id              BIGSERIAL PRIMARY KEY,
  message_key     TEXT NOT NULL,
  attachment_name TEXT NOT NULL DEFAULT '',
  graph_id        TEXT NOT NULL,
  web_link        TEXT,
  subject         TEXT,
  from_address    TEXT,
  received_at     TIMESTAMPTZ,
  parsed          JSONB,
  readable        BOOLEAN NOT NULL DEFAULT FALSE,
  state           TEXT NOT NULL DEFAULT 'new',   -- new | unknown | done | ignored | gone
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (message_key, attachment_name)
);
-- Keurder gevraagd om een verbeterd verslag (foute of ontbrekende EAN)
ALTER TABLE inspection_report_mails ADD COLUMN IF NOT EXISTS ean_asked_at TIMESTAMPTZ;
ALTER TABLE inspection_report_mails ADD COLUMN IF NOT EXISTS ean_asked_by TEXT;
ALTER TABLE inspection_report_mails ADD COLUMN IF NOT EXISTS ask_reasons TEXT;   -- waarom: ean, naam, adres, anders (komma's ertussen)
-- Verslag zonder project: klant voorstellen op basis van het adres in Teamleader
ALTER TABLE inspection_report_mails ADD COLUMN IF NOT EXISTS tl_match JSONB;
ALTER TABLE inspection_report_mails ADD COLUMN IF NOT EXISTS tl_checked_at TIMESTAMPTZ;
-- Keuring zonder project factureren: via een losse bestelling (conceptfactuur in Teamleader), of 'nvt' = niet factureren
ALTER TABLE inspection_reports ADD COLUMN IF NOT EXISTS loose_order_id INTEGER;
ALTER TABLE inspection_reports ADD COLUMN IF NOT EXISTS invoice_state TEXT;
ALTER TABLE inspection_report_mails ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ; -- te vroeg verplaatste mail teruggezet
ALTER TABLE inspection_report_mails ADD COLUMN IF NOT EXISTS chosen JSONB; -- zelf gekozen klant/project {projectId, customer, title}
-- bedrijf: geen rijksregisternummer nodig, dus ook niet vragen of herinneren
UPDATE inspection_requests q SET rrn_ok = TRUE WHERE NOT q.rrn_ok AND (q.customer_tl_type = 'company'
  OR EXISTS (SELECT 1 FROM projects p JOIN deals d ON d.deal_id = p.deal_id WHERE p.project_id = q.project_id AND d.customer_tl_type = 'company'));
-- Bevestigingsmails van Fluvius: installatienummer bij het verslag, de mail (.eml) in het klantdossier
CREATE TABLE IF NOT EXISTS fluvius_mails (
  message_key TEXT PRIMARY KEY,
  graph_id    TEXT NOT NULL,
  subject     TEXT,
  received_at TIMESTAMPTZ NOT NULL,
  ean         TEXT,
  kind        TEXT,
  parsed      JSONB,
  report_id   BIGINT REFERENCES inspection_reports(id) ON DELETE SET NULL,
  item_id     TEXT,
  web_url     TEXT,
  tries       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_fluvius_mails_report ON fluvius_mails(report_id);
-- laadpunt: aan te melden vermogen = vermogen van het toestel (typeplaatje), los van de zekering
UPDATE inspection_reports SET power_kva = plate_kw WHERE kind = 'laad' AND power_kva IS NULL AND plate_kw IS NOT NULL;
-- datum indienstname is altijd de keuringsdatum
UPDATE inspection_reports SET commissioning_date = inspection_date WHERE commissioning_date IS DISTINCT FROM inspection_date;
-- onderbroken door een herstart: opnieuw laten proberen
UPDATE inspection_reports SET invoice_state = NULL WHERE invoice_state = 'bezig';
-- Batterij, omvormer en panelen zoals ze op het keuringsverslag staan; NULL = nog niet uitgelezen
ALTER TABLE inspection_reports ADD COLUMN IF NOT EXISTS devices JSONB;
-- Ontbrekende grootboekrekening op facturen aangevuld via de cockpit: vorige toestand en resultaat
CREATE TABLE IF NOT EXISTS invoice_ledger_fixes (
  id         SERIAL PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  number     TEXT,
  before     JSONB NOT NULL,
  ok         BOOLEAN,
  error      TEXT,
  author     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Materiaal achteraan op een concept gezet (oude toestand bewaard)
CREATE TABLE IF NOT EXISTS invoice_material_adds (
  id         SERIAL PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  before     JSONB NOT NULL,
  lines      JSONB NOT NULL,
  ok         BOOLEAN,
  error      TEXT,
  author     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Mijn VerbouwPremie: toestellen (één keer per model), attest per project, en wie tekent
CREATE TABLE IF NOT EXISTS premium_devices (
  id            SERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,               -- boiler | ll | lw | geo | hybride
  brand         TEXT NOT NULL,
  model         TEXT NOT NULL,
  match_terms   TEXT,                        -- extra zoekwoorden om het toestel in de offerte te herkennen
  thermal_kw    NUMERIC(6,2),
  compressor_kw NUMERIC(6,2),
  label         TEXT,                        -- A+ | A++ | A+++
  ns            NUMERIC(6,2),
  refrigerant   TEXT,
  can_cool      BOOLEAN,
  smart_grid    BOOLEAN,
  label_file    BYTEA,
  label_name    TEXT,
  label_type    TEXT,
  created_by    TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_premium_devices_model ON premium_devices(kind, lower(brand), lower(model));
CREATE TABLE IF NOT EXISTS premium_files (
  project_id    TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  state         TEXT NOT NULL,               -- wacht (nog niet volledig gefactureerd) | oud (vóór de start) | todo | klaar (getekend) | verstuurd | nvt
  invoice_date  DATE,                        -- eindfactuur
  invoice_number TEXT,
  device_id     INTEGER REFERENCES premium_devices(id) ON DELETE SET NULL,
  form          JSONB,
  answers       JSONB,
  pdf           BYTEA,
  signed_at     TIMESTAMPTZ,
  signed_by     TEXT,
  sent_at       TIMESTAMPTZ,
  checked_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- state nvt = geen premie voor dit project; reden: epb (EPB-plichtige nieuwbouw of verbouwing) of anders
ALTER TABLE premium_files ADD COLUMN IF NOT EXISTS nvt_reason TEXT;
ALTER TABLE premium_files ADD COLUMN IF NOT EXISTS nvt_by TEXT;
ALTER TABLE premium_files ADD COLUMN IF NOT EXISTS nvt_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS premium_signer (
  id         INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  rescert    TEXT NOT NULL,
  signature  BYTEA NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO premium_devices (kind, brand, model, match_terms, thermal_kw, compressor_kw, label)
SELECT * FROM (VALUES ('boiler','Atlantic','Calypso VM150','Calypso 150',2.15,0.35,'A+')) v WHERE NOT EXISTS (SELECT 1 FROM premium_devices);

-- Regiewerk per project: begin/einde en soort werk van de uren, en per project wat meetelt, verplaatsingen en prijzen
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ;
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS invoiceable BOOLEAN;
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS work_type TEXT;
CREATE TABLE IF NOT EXISTS project_regie (
  project_id TEXT PRIMARY KEY,
  data       JSONB NOT NULL DEFAULT '{}',
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE project_regie ADD COLUMN IF NOT EXISTS told JSONB; -- tarieven aan de klant meegedeeld: {at, to, rates}
ALTER TABLE project_regie ADD COLUMN IF NOT EXISTS route JSONB; -- berekende enkele rit van het magazijn naar de werf
-- Welke uren, ritten en materialen al op een regiefactuur staan
CREATE TABLE IF NOT EXISTS regie_invoices (
  id          BIGSERIAL PRIMARY KEY,
  project_id  TEXT NOT NULL,
  invoice_id  TEXT NOT NULL,
  keys        JSONB NOT NULL DEFAULT '[]',
  amount_excl NUMERIC,
  author      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_regie_invoices_project ON regie_invoices(project_id);
-- Regieproject dat bij een ticket hoort: samen gefactureerd met de interventies en losse bestellingen van dat ticket
ALTER TABLE projects ADD COLUMN IF NOT EXISTS ticket_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_projects_ticket ON projects(ticket_id) WHERE ticket_id IS NOT NULL;
-- Afspraak -> project dat Teamleader niet kent (regieproject) of dat achteraf in de cockpit gekozen werd
CREATE TABLE IF NOT EXISTS agenda_event_project (
  event_id TEXT PRIMARY KEY,
  deal_id  TEXT NOT NULL REFERENCES deals(deal_id) ON DELETE CASCADE,
  set_by   TEXT,
  set_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Laatst gekende status van Teamleader-afspraken (afgewerkt, werkbon): blijft na een herstart van de server of als Teamleader even niet antwoordt
CREATE TABLE IF NOT EXISTS agenda_tl_status (
  event_id   TEXT PRIMARY KEY,
  done       BOOLEAN NOT NULL DEFAULT FALSE,
  work_order BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Werkbonnen/uren zonder project die niet gefactureerd worden: niet meer tonen in "Zonder project" (u:<uren> of w:<werkbon>)
CREATE TABLE IF NOT EXISTS work_ignored (
  key        TEXT PRIMARY KEY,
  author     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Projecten waarbij geen (volledige) kostprijs hoort, bv. enkel programmatie: niet meer melden bij "Ontbrekende bedragen"
CREATE TABLE IF NOT EXISTS deal_no_cost (
  deal_id    TEXT PRIMARY KEY,
  author     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Facturatieoverzicht (vervangt de Excel van Isabel): alle facturen en creditnota's uit Teamleader, per klant en project
CREATE TABLE IF NOT EXISTS tl_invoices (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL DEFAULT 'factuur',      -- factuur | creditnota
  number        TEXT,
  status        TEXT,                                 -- draft | outstanding | matched | booked
  invoice_date  DATE,
  excl          NUMERIC NOT NULL DEFAULT 0,
  incl          NUMERIC,
  customer_id   TEXT,
  customer_type TEXT,
  customer_name TEXT,
  project_ref   TEXT,
  deal_ref      TEXT,
  invoice_ref   TEXT,                                 -- creditnota: de gecrediteerde factuur
  title         TEXT,                                 -- eerste regel, enkel opgezocht bij facturen zonder project
  web_url       TEXT,
  seen_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tl_invoices_customer ON tl_invoices(customer_id);
ALTER TABLE deals ADD COLUMN IF NOT EXISTS reference TEXT;   -- dealnummer in Teamleader, bv. 2025/2660
-- Aanvullingen van Isabel/Steven bij wat uit Teamleader komt. key: c:<klant>, d:<deal>, m:<eigen werk>, i:<factuur>
CREATE TABLE IF NOT EXISTS ledger_edits (
  key        TEXT PRIMARY KEY,
  data       JSONB NOT NULL DEFAULT '{}',
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Eigen werken (zonder deal) en eigen regels in het overzicht
CREATE TABLE IF NOT EXISTS ledger_items (
  id            SERIAL PRIMARY KEY,
  customer_id   TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ledger_lines (
  id         SERIAL PRIMARY KEY,
  item_key   TEXT NOT NULL,                           -- d:<deal> of m:<eigen werk>
  label      TEXT,
  excl       NUMERIC,
  vat_rate   NUMERIC,
  number     TEXT,
  line_date  DATE,
  color      TEXT,                                    -- blauw (concept) | oranje (nog te factureren) | NULL
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_lines_item ON ledger_lines(item_key);
-- Projecten uit de oude projectmodule van Teamleader, ook afgewerkte: factuur -> project -> deal
CREATE TABLE IF NOT EXISTS tl_projects (
  id      TEXT PRIMARY KEY,
  deal_id TEXT,
  title   TEXT,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Offertenummer dat op de factuur vermeld staat ("Onze referentie: 3058", "volgens offerte 2025/3058"); '' = nagekeken, niets gevonden
ALTER TABLE tl_invoices ADD COLUMN IF NOT EXISTS offer_ref TEXT;
-- Omschrijving van de schijf zoals op de factuur ("30% na plaatsing"; '' = nagekeken, geen) en verrekeningen in min op die factuur
ALTER TABLE tl_invoices ADD COLUMN IF NOT EXISTS step TEXT;
ALTER TABLE tl_invoices ADD COLUMN IF NOT EXISTS settled NUMERIC;
ALTER TABLE tl_invoices ADD COLUMN IF NOT EXISTS step_total NUMERIC;
-- Facturatie-Excel van Isabel, ingelezen zolang Excel en cockpit naast elkaar lopen. Enkel het laatste bestand telt; vijf bewaard.
CREATE TABLE IF NOT EXISTS ledger_excel (
  id          SERIAL PRIMARY KEY,
  file_name   TEXT,
  uploaded_by TEXT,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  data        JSONB NOT NULL
);

-- Leeskopie van de Teamleader-agenda: snel zoeken, en de controle "Alles gefactureerd?" ziet ook verwijderde afspraken (gone_at)
CREATE TABLE IF NOT EXISTS agenda_copy (
  event_id         TEXT PRIMARY KEY,
  title            TEXT,
  description      TEXT,
  date             DATE NOT NULL,
  end_date         DATE NOT NULL,
  start_time       TEXT,
  end_time         TEXT,
  user_ids         TEXT[] NOT NULL DEFAULT '{}',
  customer         JSONB,
  deal_id          TEXT,
  activity_type_id TEXT,
  search           TEXT NOT NULL DEFAULT '',
  gone_at          TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agenda_copy_end ON agenda_copy(end_date);
-- "Alles gefactureerd?": niet te factureren, altijd met reden. key: e:<afspraak>, u:<uren>, w:<werkbon>
CREATE TABLE IF NOT EXISTS billing_check_exempt (
  key        TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,
  author     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Nagekeken en afgesloten weken (maandag)
CREATE TABLE IF NOT EXISTS billing_check_weeks (
  week      DATE PRIMARY KEY,
  closed_by TEXT,
  closed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- "Wacht op antwoord": mails die Steven stuurde en waarop hij binnen x dagen antwoord verwacht (BCC naar steven+5@…)
CREATE TABLE IF NOT EXISTS awaited_mails (
  id              SERIAL PRIMARY KEY,
  message_key     TEXT NOT NULL UNIQUE,                 -- Message-ID van de (laatste) mail
  graph_id        TEXT,
  conversation_id TEXT,
  subject         TEXT NOT NULL DEFAULT '',
  to_emails       TEXT[] NOT NULL DEFAULT '{}',
  cc_emails       TEXT[] NOT NULL DEFAULT '{}',
  to_name         TEXT,
  preview         TEXT,
  web_link        TEXT,
  sent_at         TIMESTAMPTZ NOT NULL,
  days            INTEGER NOT NULL,
  due_on          DATE NOT NULL,
  status          TEXT NOT NULL DEFAULT 'wacht',        -- wacht | nakijken | bellen | antwoord | klaar | fout
  reminders       INTEGER NOT NULL DEFAULT 0,
  last_reminder   TIMESTAMPTZ,
  announced_at    TIMESTAMPTZ,                          -- in de ochtendmail aangekondigd
  custom_text     TEXT,                                 -- eigen tekst voor de volgende herinnering
  auto_remind     BOOLEAN NOT NULL DEFAULT TRUE,
  note            TEXT,
  reply_at        TIMESTAMPTZ,
  reply_from      TEXT,
  reply_preview   TEXT,
  reply_link      TEXT,
  deal_id         TEXT,
  deal_label      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_awaited_mails_status ON awaited_mails(status);
-- Elke herinnering één keer: eerst reserveren, dan versturen
CREATE TABLE IF NOT EXISTS awaited_mail_reminders (
  mail_id INTEGER NOT NULL REFERENCES awaited_mails(id) ON DELETE CASCADE,
  n       INTEGER NOT NULL,
  sent_by TEXT,
  at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mail_id, n)
);
-- Wie antwoordt er voor een (centraal) adres? reply_from = e-mailadres of @domein; onthouden voor volgende mails naar dat adres
CREATE TABLE IF NOT EXISTS awaited_reply_from (
  address    TEXT NOT NULL,
  reply_from TEXT NOT NULL,
  author     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (address, reply_from)
);

-- Datasheets uit "Handleidingen" automatisch in de klantdossiers (documents/datasheetService.js)
CREATE TABLE IF NOT EXISTS deal_materials (
  deal_id    TEXT PRIMARY KEY,
  work       JSONB,                       -- materiaal van de aanvaarde offerte, zonder prijzen; NULL = geen aanvaarde offerte
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS datasheet_terms (
  file_id    TEXT PRIMARY KEY,
  terms      TEXT NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS project_datasheets (
  project_id TEXT NOT NULL,
  file_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  folder_id  TEXT NOT NULL,
  copied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, file_id)
);
-- Waar een datasheet vandaan komt (site van de fabrikant)
CREATE TABLE IF NOT EXISTS datasheet_sources (
  url      TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  file_id  TEXT,
  error    TEXT,
  tried_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Eigen machines en gereedschap: waar hoort elk toestel te zitten (bestelwagen, magazijn)? Locaties = repair_locations.
CREATE TABLE IF NOT EXISTS machines (
  id          SERIAL PRIMARY KEY,
  brand       TEXT,
  name        TEXT NOT NULL,          -- omschrijving, bv. "Accu-Haakse Slijper"
  model       TEXT,                   -- artikelnummer, bv. "DGA 506"
  serial      TEXT,
  location_id INTEGER REFERENCES repair_locations(id) ON DELETE SET NULL,
  manual      TEXT,                   -- naam van de handleiding als die anders heet dan het artikelnummer
  note        TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  updated_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_machines_location ON machines(location_id);

-- Al gefactureerd materiaal: lijnen van de factuur ([{ s: blok, d: omschrijving, q: aantal, p: prijs, t: totaal, u: eenheid }]); NULL = nog in te lezen
ALTER TABLE tl_invoices ADD COLUMN IF NOT EXISTS lines JSONB;
ALTER TABLE tl_invoices ADD COLUMN IF NOT EXISTS lines_at TIMESTAMPTZ;
ALTER TABLE tl_invoices ADD COLUMN IF NOT EXISTS tl_updated TEXT;
-- Verbetering per omschrijving: wel of geen materiaal
CREATE TABLE IF NOT EXISTS material_line_kinds (
  key        TEXT PRIMARY KEY,
  material   BOOLEAN NOT NULL,
  author     TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Klanten die samen horen (bv. een koppel en hun bedrijf): samen getoond in "Al gefactureerd materiaal". Enkel in de cockpit.
CREATE TABLE IF NOT EXISTS customer_groups (
  customer_id TEXT PRIMARY KEY,
  group_key   TEXT NOT NULL,
  name        TEXT,
  author      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_customer_groups_key ON customer_groups(group_key);

-- Productgroepen met opslag op de aankoopprijs (30 = 100 wordt 130)
CREATE TABLE IF NOT EXISTS product_groups (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  markup     NUMERIC(7,2) NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Teamleader-artikelen die in een samenstelling gebruikt worden, met hun laatst gelezen aankoopprijs
CREATE TABLE IF NOT EXISTS priced_products (
  product_id TEXT PRIMARY KEY,
  code       TEXT,
  name       TEXT NOT NULL,
  purchase   NUMERIC(14,4),
  unit       TEXT,
  group_id   INTEGER REFERENCES product_groups(id) ON DELETE SET NULL,
  markup     NUMERIC(7,2),                            -- eigen opslag; NULL = die van de productgroep
  gone       BOOLEAN NOT NULL DEFAULT FALSE,          -- gewist in Teamleader
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Samengestelde artikelen: staan in Teamleader als één gewoon artikel
CREATE TABLE IF NOT EXISTS assemblies (
  id              SERIAL PRIMARY KEY,
  name            TEXT NOT NULL,
  code            TEXT NOT NULL,
  description     TEXT,
  show_items      BOOLEAN NOT NULL DEFAULT FALSE,     -- onderdelen in de omschrijving op de offerte
  hours           NUMERIC(8,2) NOT NULL DEFAULT 0,
  hourly_rate     NUMERIC(8,2),                       -- NULL = standaard uurtarief
  tl_product_id   TEXT UNIQUE,
  pushed_purchase NUMERIC(14,2),
  pushed_selling  NUMERIC(14,2),
  pushed_at       TIMESTAMPTZ,
  pushed_by       TEXT,
  dirty           BOOLEAN NOT NULL DEFAULT FALSE,     -- gewijzigd sinds de laatste keer naar Teamleader
  archived        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS assembly_items (
  id          SERIAL PRIMARY KEY,
  assembly_id INTEGER NOT NULL REFERENCES assemblies(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL DEFAULT 0,
  product_id  TEXT NOT NULL REFERENCES priced_products(product_id),
  quantity    NUMERIC(12,3) NOT NULL CHECK (quantity > 0)
);
CREATE INDEX IF NOT EXISTS idx_assembly_items_assembly ON assembly_items(assembly_id);
CREATE INDEX IF NOT EXISTS idx_assembly_items_product ON assembly_items(product_id);
-- Wat er in een samenstelling zat, telkens ze naar Teamleader ging ([{ name, code, unit, quantity }]); voor materiaallijst en voorziene uren
CREATE TABLE IF NOT EXISTS assembly_versions (
  id            SERIAL PRIMARY KEY,
  assembly_id   INTEGER NOT NULL,
  tl_product_id TEXT NOT NULL,
  hours         NUMERIC(8,2) NOT NULL DEFAULT 0,
  items         JSONB NOT NULL,
  pushed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_assembly_versions_product ON assembly_versions(tl_product_id);
-- Samenstellingen die al in Teamleader stonden voor deze tabel bestond
INSERT INTO assembly_versions (assembly_id, tl_product_id, hours, items, pushed_at)
SELECT a.id, a.tl_product_id, COALESCE(a.hours, 0),
       (SELECT jsonb_agg(jsonb_build_object('name', p.name, 'code', p.code, 'unit', p.unit, 'quantity', i.quantity) ORDER BY i.position)
          FROM assembly_items i JOIN priced_products p ON p.product_id = i.product_id WHERE i.assembly_id = a.id),
       COALESCE(a.pushed_at, now())
  FROM assemblies a
 WHERE a.tl_product_id IS NOT NULL AND EXISTS (SELECT 1 FROM assembly_items i WHERE i.assembly_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM assembly_versions v WHERE v.assembly_id = a.id);
-- Toeslag regie: werkuren in de prijs van een samenstelling (tellen niet mee in regie) en prijssoort van een losse bestelling
ALTER TABLE assembly_versions ADD COLUMN IF NOT EXISTS labour NUMERIC(12,2);
ALTER TABLE loose_orders ADD COLUMN IF NOT EXISTS regie_prices BOOLEAN NOT NULL DEFAULT FALSE;
