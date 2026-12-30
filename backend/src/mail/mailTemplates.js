/**
 * Klantmails bij een faseovergang: standaardteksten, invulvelden en de keuze welke tekst geldt.
 *
 * Per fase is er één basismail. Optioneel kan per projecttype (dezelfde sleutels als de
 * typefilters in de cockpit: pv, bat, laad, wp, wplw, ...) een eigen versie bestaan.
 * Bestaat er voor het type geen eigen versie, dan geldt de basismail.
 */

/** Fasen waarbij de klant (standaard) een mail krijgt. Sleutel = de fase waarin het project TERECHTKOMT. */
const MAIL_PHASES = [
  { code: '03', label: 'Materialen in afwachting van levering' },
  { code: '03b', label: 'Geleverd, wachten op OK' },
  // voorstel bij het op klaar zetten van "Uitvoering in te plannen" (vraag of de datum past)
  { code: '05v', label: 'Voorstel uitvoeringsdatum (vraag aan klant)' },
  // bevestiging nadat de klant akkoord gaf (vinkje "bevestigd" op de Kanban)
  { code: '05', label: 'Uitvoering ingepland (bevestiging)' },
  { code: '06', label: 'Uitvoering afgewerkt' },
  // kaart naar "Keuring in te plannen": voorstel keuringsdag + formulier (rijksregisternummer, EAN)
  { code: 'kp', label: 'Voorstel keuringsdatum (Keuring in te plannen)' },
  // geen fase: uur van de keuring, vanaf de dagfiche van de keuringsdag
  { code: 'ku', label: 'Uur van de keuring (dagfiche keuringsdag)' },
  // geen fase: rijksregisternummer ontbreekt nog voor de aanmelding bij Fluvius
  { code: 'kr', label: 'Rijksregisternummer opvragen (Verslagen & Fluvius)' },
  // geen fase: automatische herinnering als rijksregisternummer/EAN na enkele dagen nog ontbreekt
  { code: 'kh', label: 'Herinnering rijksregisternummer/EAN (automatisch)' },
  // geen fase: goedgekeurd keuringsverslag naar de klant (pdf in bijlage)
  { code: 'kv', label: 'Keuringsverslag + review (Verslagen & Fluvius)' },
  // geen fase: aannemersattest + productlabel, met uitleg hoe de klant de premie zelf aanvraagt
  { code: 'pa', label: 'Premieattest warmtepomp(boiler) (Premies)' },
  { code: '07', label: 'Administratie afgewerkt' },
  // geen fase: mail bij het invullen of wijzigen van de leverdatum op de Kanban
  { code: 'lev', label: 'Leverdatum doorgegeven (Kanban)' },
  { code: 'levw', label: 'Leverdatum gewijzigd (Kanban)' },
  // geen fase: bevestiging van een afspraak die in de Planning gemaakt of verzet werd
  // geen fase: uitnodiging / voorstel van een afspraak uit de Planning (klant bevestigt per mail of telefoon)
  { code: 'afv', label: 'Uitnodiging afspraak – past dit? (Planning)' },
  { code: 'afs', label: 'Bevestiging afspraak (Planning)' },
  // geen fase: een bestaande afspraak werd in de Planning verzet (vinkje bij het bewaren)
  { code: 'afsw', label: 'Afspraak gewijzigd (Planning)' },
];

/** Typesleutels: specifieke eerst, zodat "lucht-water" voorgaat op "warmtepomp (alle)". */
const TYPE_KEYS = ['wplw', 'wpll', 'pv', 'bat', 'laad', 'wp', 'boiler', 'verw', 'vent', 'sanitair', 'elek', 'net', 'overig'];

const PLACEHOLDERS = [
  { key: 'aanspreking', help: 'Beste Steven (voornaam), of Beste klant als de voornaam niet gekend is' },
  { key: 'klant', help: 'volledige klantnaam' },
  { key: 'voornaam', help: 'voornaam van de klant (indien gekend)' },
  { key: 'projecttype', help: 'titel van het project, bv. "Lucht-water warmtepomp"' },
  { key: 'fase', help: 'naam van de nieuwe fase' },
  { key: 'leverdatum', help: 'bevestigde leverdatum (ingevuld op de Kanban)' },
  { key: 'vorigeleverdatum', help: 'de vorige leverdatum (mail "Leverdatum gewijzigd")' },
  { key: 'uitvoeringsdatum', help: 'geplande uitvoeringsdatum (indien gekend); bij meerdere dagen "8 december 2026 tot en met 10 december 2026"' },
  { key: 'keuringsdatum', help: 'voorgestelde keuringsdag (eerstvolgende keuringsdag met vrije plaats)' },
  { key: 'keuringslink', help: 'persoonlijke link naar het formulier (datum bevestigen, rijksregisternummer, EAN)' },
  { key: 'keuringsuur', help: 'gepland uur van de keuring, bv. "9:30" (dagfiche keuringsdag)' },
  { key: 'keuringsvraag', help: 'in "Voorstel keuringsdatum": vraag naar rijksregisternummer en/of EAN, enkel wat nog niet in Teamleader staat (leeg als alles gekend is)' },
  { key: 'keuringsgegevens', help: 'vraag om het ontbrekende rijksregisternummer en/of EAN met de persoonlijke link (leeg als alles binnen is; staat er niet in, dan wordt hij onderaan toegevoegd)' },
  { key: 'verslagnummer', help: 'nummer van het keuringsverslag (mail "Keuringsverslag")' },
  { key: 'fluviuszin', help: 'zin dat de installatie aangemeld is bij Fluvius (leeg zolang dat niet aangeduid is)' },
  { key: 'herinneringszin', help: 'in "Herinnering rijksregisternummer/EAN": waarvoor we de gegevens vragen (keuring gepland, dag nog te bevestigen of aanmelding bij Fluvius)' },
  { key: 'ontbrekend', help: 'in "Herinnering rijksregisternummer/EAN": lijst van wat nog ontbreekt' },
  { key: 'premietoestel', help: 'in "Premieattest": "warmtepomp" of "warmtepompboiler"' },
  { key: 'facturenlijst', help: 'in "Premieattest": alle geboekte facturen van het project, onder elkaar' },
  { key: 'eanzin', help: 'in "Premieattest": de EAN-code van de klant, of waar hij ze vindt' },
  { key: 'fossielzin', help: 'in "Premieattest": extra bewijs bij een lucht-luchtwarmtepomp die kan koelen (anders leeg)' },
  { key: 'uiterstedatum', help: 'in "Premieattest": 2 jaar na de eindfactuur' },
  { key: 'uur', help: 'uur van de uitvoering, bv. "van 8:00 tot 16:00" (leeg als niet gekend)' },
  { key: 'wachtenop', help: 'waarop we wachten (fase "Geleverd, wachten op OK")' },
  { key: 'afspraak', help: 'waarvoor we komen: titel van de afspraak zonder klantnaam, anders de titel van de deal, anders "een bezoek ter plaatse" (mails afspraak Planning)' },
  { key: 'afspraakdatum', help: 'datum van de afspraak, bv. "dinsdag 16 december 2026" (mail "Bevestiging afspraak")' },
  { key: 'tarieven', help: 'de regietarieven van het project (mails afspraak Planning; leeg als het geen regiewerk is, en staat het veld er niet in, dan komen ze bij regiewerk onderaan de tekst)' },
  { key: 'vorigeafspraak', help: 'het vroegere tijdstip, bv. "Voorheen: dinsdag 16 december 2026 om 8:00." (mail "Afspraak gewijzigd"; leeg als niet gekend)' },
  { key: 'reviewlink', help: 'link naar jullie Google-reviewpagina (Instellingen)' },
];

/** Marker voor een invulveld zonder waarde: de cockpit laat de mail niet vertrekken zolang die erin staat. */
const MISSING = (label) => `[${label} invullen]`;

/** Oude tekst-handtekening (stond vroeger onderaan de standaardteksten). Wordt nu automatisch
 *  weggehaald: de handtekening met logo komt er bij het versturen onder (mailSignature.js). */
const LEGACY_SIGNATURE = '\n\nMet vriendelijke groeten,\nHet Ecofinity-team\nEcofinity BV · Energy & Building Solutions\ninfo@ecofinity.eu · 055 49 58 65';
const SIGNATURE = '';

/** Haal een (oude) handtekening onderaan de tekst weg, zodat ze niet dubbel staat. */
function stripSignature(text) {
  let t = String(text || '').replace(/\s+$/, '');
  const legacy = LEGACY_SIGNATURE.trim();
  if (t.endsWith(legacy)) t = t.slice(0, -legacy.length);
  t = t.replace(/\n\s*Met vriendelijke groeten,?\s*(\n[^\n]*){0,4}$/i, (m) => (/ecofinity/i.test(m) ? '' : m));
  return t.replace(/\s+$/, '');
}

const DEFAULT_TEMPLATES = {
  '03': {
    subject: 'Uw materiaal is besteld – {projecttype}',
    body: '{aanspreking},\n\nGoed nieuws: het materiaal voor uw project "{projecttype}" is besteld bij onze leverancier. '
      + 'We wachten nu op de levering.\n\n'
      + 'Zodra we een bevestigde leverdatum hebben en alles bij ons binnen is, nemen we contact met u op om de uitvoering in te plannen.' + SIGNATURE,
  },
  lev: {
    subject: 'Voorziene leverdatum van uw materiaal – {projecttype}',
    body: '{aanspreking},\n\nGraag houden we u op de hoogte over uw project "{projecttype}". '
      + 'Onze leverancier heeft {leverdatum} opgegeven als voorziene leverdatum van het materiaal.\n\n'
      + 'Dit is een datum van de leverancier; wij hebben er zelf helaas geen invloed op. '
      + 'Zodra alles bij ons binnen is, nemen we contact met u op om de uitvoering in te plannen. '
      + 'Wijzigt de leverdatum nog, dan laten we het u weten.' + SIGNATURE,
  },
  levw: {
    subject: 'Gewijzigde leverdatum van uw materiaal – {projecttype}',
    body: '{aanspreking},\n\nOnze leverancier heeft de voorziene leverdatum van het materiaal voor uw project "{projecttype}" gewijzigd. '
      + 'De nieuwe voorziene leverdatum is {leverdatum} (eerder was dat {vorigeleverdatum}).\n\n'
      + 'Zodra alles bij ons binnen is, nemen we contact met u op om de uitvoering in te plannen. '
      + 'Onze excuses voor het eventuele ongemak.' + SIGNATURE,
  },
  '03b': {
    subject: 'Uw materiaal is geleverd – {projecttype}',
    body: '{aanspreking},\n\nHet materiaal voor uw project "{projecttype}" is intussen bij ons geleverd.\n\n'
      + 'Voor we de uitvoering kunnen inplannen, wachten we nog op: {wachtenop}.\n\n'
      + 'Laat u ons weten wanneer alles klaar is? Dan zoeken we samen een geschikte datum.' + SIGNATURE,
  },
  '05v': {
    subject: 'Voorstel uitvoeringsdatum – {projecttype}',
    body: '{aanspreking},\n\nGoed nieuws: alles is klaar om uw project "{projecttype}" uit te voeren. '
      + 'Wij stellen voor om de werken uit te voeren op {uitvoeringsdatum}{uur}.\n\n'
      + 'Past deze datum voor u? Laat het ons even weten door op deze mail te antwoorden. '
      + 'Past ze niet, geef dan gerust enkele data door die wel passen, dan zoeken we samen een oplossing.' + SIGNATURE,
  },
  kp: {
    subject: 'Keuring van uw installatie – {projecttype}',
    body: '{aanspreking},\n\nDe werken voor uw project "{projecttype}" zijn afgerond. Nu volgt nog de keuring van uw installatie. '
      + 'Wij stellen voor om de keuring te laten uitvoeren op {keuringsdatum}. Het juiste uur laten we u weten zodra de planning van die dag rond is.\n\n'
      + 'Wilt u via onderstaande link laten weten of die dag past (of een andere keuringsdag kiezen)?{keuringsvraag}\n\n'
      + '{keuringslink}\n\nDe link is persoonlijk; uw gegevens komen rechtstreeks in uw klantdossier.' + SIGNATURE,
  },
  ku: {
    subject: 'Uur van uw keuring op {keuringsdatum}',
    body: '{aanspreking},\n\nDe planning van de keuringsdag is rond. De keurder komt op {keuringsdatum} omstreeks {keuringsuur} langs voor de keuring van uw installatie ({projecttype}).\n\n'
      + 'De keurder doet die dag een ronde langs meerdere klanten; door het verkeer of een vorige keuring kan het iets vroeger of later worden. '
      + 'Zorg er a.u.b. voor dat de keurder vlot bij de installatie en de elektriciteitskast kan.\n\n'
      + '{keuringsgegevens}\n\n'
      + 'Past dit uur echt niet? Laat het ons dan zo snel mogelijk weten door op deze mail te antwoorden of te bellen naar 055 49 58 65.' + SIGNATURE,
  },
  kr: {
    subject: 'Nog één gegeven nodig om uw installatie aan te melden bij Fluvius',
    body: '{aanspreking},\n\nUw installatie ({projecttype}) is gekeurd en in orde. Wij melden ze graag in uw naam aan bij netbeheerder Fluvius, zodat u daar zelf niets voor hoeft te doen.\n\n'
      + 'Daarvoor hebben we enkel nog uw rijksregisternummer nodig. U vindt het op de achterkant van uw identiteitskaart. Geef het veilig door via uw persoonlijke link:\n\n'
      + '[Gegevens doorgeven]({keuringslink})\n\n'
      + 'We gebruiken uw nummer enkel voor deze aanmelding. Zodra we het hebben, brengen wij de rest in orde.' + SIGNATURE,
  },
  kh: {
    subject: 'Kleine herinnering: gegevens voor de keuring van uw installatie',
    body: '{aanspreking},\n\n{herinneringszin}\n\n'
      + 'Misschien is het aan uw aandacht ontsnapt, maar hiervoor missen we nog:\n{ontbrekend}\n\n'
      + 'U kunt dit veilig doorgeven via uw persoonlijke link. Het duurt maar een minuutje:\n\n'
      + '[Gegevens doorgeven]({keuringslink})\n\n'
      + 'Lukt het niet of hebt u vragen? Antwoord gerust op deze mail of bel 055 49 58 65. Heeft u de gegevens intussen al bezorgd, dan mag u deze mail als niet verzonden beschouwen.\n\nAlvast bedankt!' + SIGNATURE,
  },
  pa: {
    subject: 'Uw premie aanvragen voor uw {premietoestel}',
    body: '{aanspreking},\n\nUw {premietoestel} is geplaatst en gefactureerd. U kunt nu zelf **Mijn VerbouwPremie** aanvragen bij de Vlaamse overheid. '
      + 'In bijlage vindt u ons aannemersattest en het Europees productlabel. U heeft ze allebei nodig.\n\n'
      + '**Zo vraagt u de premie aan**\n'
      + '1. Ga naar [Mijn VerbouwLoket](https://loket.mijnverbouwpremie.be) en meld u aan met itsme of uw identiteitskaart.\n'
      + '2. Kies "Mijn VerbouwPremie start nieuwe aanvraag".\n'
      + '3. Vul de gegevens van uw woning in. {eanzin}\n'
      + '4. Duid de categorie "{premietoestel}" aan.\n'
      + '5. Laad het attest, het productlabel en onze facturen op. Elke factuur apart:\n{facturenlijst}\n'
      + '6. Vul uw rekeningnummer in en klik in de laatste stap op "Indienen". Pas dan is uw aanvraag verstuurd.\n\n'
      + '{fossielzin}\n\n'
      + '**Wacht niet te lang:** u kunt aanvragen tot 2 jaar na onze eindfactuur, dus uiterlijk {uiterstedatum}. Voor sommige aanvragers stopt deze premie al eind 2027.\n\n'
      + 'De Vlaamse overheid beslist of u de premie krijgt en hoeveel ze bedraagt. Hulp nodig bij de aanvraag? Bel gratis 1700 of ga langs bij het woonloket van uw gemeente.' + SIGNATURE,
  },
  kv: {
    subject: 'Uw installatie is goedgekeurd – {projecttype}',
    body: '{aanspreking},\n\nGoed nieuws: uw installatie ({projecttype}) werd op {keuringsdatum} gekeurd en **goedgekeurd**. '
      + 'In bijlage vindt u het officiële keuringsverslag. Bewaar het goed bij uw woningdossier: u heeft het nodig bij een latere keuring of bij de verkoop van uw woning.\n\n'
      + '{fluviuszin}\n\n'
      + '**Heeft u nog vragen over uw installatie?**\n'
      + 'Aarzel niet om ons te contacteren: antwoord gewoon op deze mail of bel 055 49 58 65. We helpen u graag verder.\n\n'
      + '**Hoe heeft u onze samenwerking ervaren?**\n'
      + 'Met een korte Google-review helpt u ons en andere mensen die een installatie overwegen. Het duurt maar een minuutje.\n\n'
      + '[Schrijf een review]({reviewlink})\n\n'
      + '**Wist u dat** Ecofinity peter is van een assistentiehond in opleiding bij Hachiko? '
      + 'Dankzij klanten zoals u kunnen we die opleiding mee steunen: voor elke 5-sterrenreview schenken we €10 aan Hachiko. [Maak kennis met Hachiko](https://www.hachiko.org/)\n\n'
      + 'Bedankt voor uw vertrouwen, en veel plezier met uw installatie!' + SIGNATURE,
  },
  '05': {
    subject: 'Bevestiging uitvoeringsdatum – {projecttype}',
    body: '{aanspreking},\n\nBedankt voor uw bevestiging. De uitvoering van uw project "{projecttype}" is definitief ingepland op {uitvoeringsdatum}{uur}.\n\n'
      + 'Zorg er a.u.b. voor dat onze technici op die dag toegang hebben tot de plaats van de werken. '
      + 'Komt er toch iets tussen? Laat het ons zo snel mogelijk weten.' + SIGNATURE,
  },
  afsw: {
    subject: 'Gewijzigd tijdstip van onze afspraak – {afspraak} – {afspraakdatum}',
    body: '{aanspreking},\n\nOnze afspraak werd gewijzigd. We komen nu op {afspraakdatum}{uur}: {afspraak}.\n\n{vorigeafspraak}\n\n'
      + 'Past dit nieuwe tijdstip niet? Laat het ons dan zo snel mogelijk weten door op deze mail te antwoorden of te bellen naar 055 49 58 65.' + SIGNATURE,
  },
  afv: {
    subject: 'Voorstel afspraak – {afspraak} – {afspraakdatum}',
    body: '{aanspreking},\n\nWij stellen voor om langs te komen op {afspraakdatum}{uur}: {afspraak}.\n\n'
      + 'Past dit voor u? Laat het ons even weten door op deze mail te antwoorden. '
      + 'Past het niet, geef dan gerust enkele momenten door die wel passen, dan zoeken we samen een oplossing.' + SIGNATURE,
  },
  afs: {
    subject: 'Bevestiging afspraak – {afspraak} – {afspraakdatum}',
    body: '{aanspreking},\n\nHierbij bevestigen we onze afspraak op {afspraakdatum}{uur}: {afspraak}.\n\n'
      + 'Zorg er a.u.b. voor dat we op dat moment toegang hebben tot de plaats van de werken. '
      + 'Komt er toch iets tussen? Laat het ons zo snel mogelijk weten, dan zoeken we samen een nieuwe datum.' + SIGNATURE,
  },
  '06': {
    subject: 'Uw installatie is afgewerkt – {projecttype}',
    body: '{aanspreking},\n\nDe werken voor uw project "{projecttype}" zijn uitgevoerd. Bedankt voor uw vertrouwen!\n\n'
      + 'We werken nu nog de administratie af (documenten, eventuele keuring en aanmelding). '
      + 'Heeft u in tussentijd vragen over uw installatie, aarzel dan niet om ons te contacteren.' + SIGNATURE,
  },
  '07': {
    subject: 'Uw dossier is volledig afgewerkt – {projecttype}',
    body: '{aanspreking},\n\nUw project "{projecttype}" is nu ook administratief volledig afgewerkt. '
      + 'U ontvangt van ons binnenkort de slotfactuur.\n\n'
      + 'Bent u tevreden over onze service? Dan zouden we het enorm waarderen als u een korte Google-review achterlaat. '
      + 'Het duurt maar een minuutje:\n{reviewlink}\n\n'
      + 'Hartelijk dank, en veel plezier met uw installatie!' + SIGNATURE,
  },
};

/** Typesleutels uit project-/dealtitel (zelfde regels als de typefilter in de cockpit). */
const TYPE_RULES = [
  ['pv', /zonnepan|omvormer|\bpv\b/], ['bat', /batt?t?erij|zoutbatterij/], ['laad', /laadpunt|laadpaal|laadkabel|laadstation/],
  ['wp', /warmtepomp(?!boiler)|lucht\s*[-\/]?\s*(lucht|water)|airco|monoblock|geotherm/],
  ['wplw', /lucht\s*[-\/]?\s*water|water\s*[-\/]?\s*lucht|geotherm/], ['wpll', /lucht\s*[-\/]?\s*lucht|airco|monoblock|koeling/],
  ['boiler', /boiler/], ['verw', /vloerverwarm|radiator|verwarming|thermostaat|buffervat|\bcv\b/], ['vent', /ventilat|renson|zehnder/],
  ['sanitair', /sanit|regenwater|waterverzacht|ontharder|water station|kraan|circulatiepomp|buitenkra/],
  ['elek', /elektric|400\s*v|verlichting/], ['net', /camera|videofoon|hikvision|wifi|netwerk|mesh/],
];
function typeKeysFor(...texts) {
  const t = texts.filter(Boolean).join(' ').toLowerCase();
  const keys = TYPE_RULES.filter(([, re]) => re.test(t)).map(([k]) => k);
  return keys.length ? keys : ['overig'];
}

/** Welke tekst geldt? templates: [{ phase_code, type_key ('' = basis), enabled, subject, body }] */
function resolveTemplate(templates, phaseCode, typeKeys = []) {
  const rows = (templates || []).filter((t) => t.phase_code === phaseCode);
  const base = rows.find((t) => !t.type_key) || null;
  const keys = TYPE_KEYS.filter((k) => typeKeys.includes(k));
  const override = keys.map((k) => rows.find((t) => t.type_key === k)).find(Boolean) || null;
  const def = DEFAULT_TEMPLATES[phaseCode] || null;
  if (!def && !base && !override) return null;
  // "aan/uit" hangt aan de basismail: staat die uit, dan gaat er voor die fase geen mail.
  const enabled = base ? base.enabled !== false : true;
  const src = override || base || def;
  return { enabled, subject: src.subject, body: src.body, source: override ? `type:${override.type_key}` : (base ? 'basis' : 'standaard') };
}

/** Velden die leeg mogen blijven (dan verdwijnen ze gewoon uit de tekst). */
/** Vroegere vaste tekst in "Voorstel keuringsdatum" (opgeslagen kopieën): wordt vervangen door {keuringsvraag}. */
const OLD_KP_ASK = ' Daar vragen we ook:\n- uw rijksregisternummer: nodig om uw installatie na de keuring aan te melden;\n- de EAN-code van uw elektriciteitsaansluiting (op uw energiefactuur, begint met 54): de keurder heeft die nodig voor het keuringsverslag.';
const OPTIONAL_FIELDS = ['uur', 'keuringsgegevens', 'vorigeafspraak', 'keuringsvraag', 'fluviuszin', 'fossielzin'];

/** Vul {invulvelden} in. Onbekend of leeg -> "[... invullen]". */
function render(text, vars) {
  return String(text || '').replace(/\{([a-z]+)\}/gi, (m, key) => {
    const k = key.toLowerCase();
    if (!PLACEHOLDERS.some((p) => p.key === k)) return m;
    const v = vars[k];
    if ((v == null || v === '') && OPTIONAL_FIELDS.includes(k)) return '';
    return v == null || v === '' ? MISSING(k) : String(v);
  });
}

/** Staat er nog een niet-ingevuld veld in de tekst? */
function missingFields(text) {
  return [...String(text || '').matchAll(/\[([a-z]+) invullen\]/g)].map((m) => m[1]);
}

const fmtDate = (d) => {
  if (!d) return null;
  const s = d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const months = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];
  return `${Number(m[3])} ${months[Number(m[2]) - 1]} ${m[1]}`;
};

/** Aanspreking uit de Teamleader-klant (contacts.info / companies.info). */
function salutationFor(customer) {
  if (!customer) return { aanspreking: 'Beste klant', klant: null, voornaam: null };
  if (customer.first_name || customer.last_name) {
    const voornaam = customer.first_name ? String(customer.first_name).trim() : null;
    const klant = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim();
    return { aanspreking: voornaam ? `Beste ${voornaam}` : `Beste ${klant}`, klant, voornaam };
  }
  const klant = customer.name ? String(customer.name).trim() : null;
  return { aanspreking: 'Beste klant', klant, voornaam: null };
}

/** Platte tekst -> eenvoudige HTML (links klikbaar, regels behouden). */
function toHtml(text, signature = '') {
  const esc = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // [tekst](https://…) alleen op een regel = knop, in een zin = link; losse adressen blijven klikbaar
  const linked = esc.replace(/^[ \t]*\[([^\]\n]{1,80})\]\((https?:\/\/[^\s<>"')]+)\)[ \t]*$|\[([^\]\n]{1,80})\]\((https?:\/\/[^\s<>"')]+)\)|https?:\/\/[^\s<"]+/gm,
    (u, bt, bu, lt, lu) => (bu ? `<a href="${bu}" style="display:inline-block;background:#4a8f29;color:#ffffff;text-decoration:none;font-weight:bold;padding:11px 22px;border-radius:6px">${bt}</a>`
      : lu ? `<a href="${lu}" style="color:#2f6417">${lt}</a>` : `<a href="${u}">${u}</a>`));
  const bold = linked.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>'); // **vet**
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${bold.replace(/\n/g, '<br>')}</div>${signature || ''}`;
}

module.exports = { OLD_KP_ASK, typeKeysFor, MAIL_PHASES, TYPE_KEYS, PLACEHOLDERS, DEFAULT_TEMPLATES, resolveTemplate, render, missingFields, fmtDate, salutationFor, toHtml, stripSignature };
