/**
 * De 7 vaste Ecofinity-projectfasen, rechtstreeks overgenomen uit Teamleader.
 * Volgorde is betekenisvol: dit IS de lifecycle (sectie 2 van de spec).
 *
 * BELANGRIJK: dit bestand introduceert nooit een alternatieve fasenstructuur.
 * Het enige wat hier gebeurt is: (1) Teamleader-fasenamen tolerant herkennen,
 * en (2) op basis daarvan de huidige fase van een project afleiden.
 */
const PHASES = [
  { code: '01', label: 'Bij bestelling' },
  { code: '02', label: 'Materiaal bestellen' },
  { code: '03', label: 'Materialen in afwachting van levering' },
  // Optionele fase (sinds nov. 2026 in de Teamleader-sjabloon). Projecten zonder deze fase slaan
  // ze gewoon over. Code '03b' sorteert tussen '03' en '04', zodat bestaande codes/historiek blijven.
  { code: '03b', label: 'Geleverd, wachten op OK', optional: true },
  { code: '04', label: 'Uitvoering in te plannen' },
  { code: '05', label: 'Uitvoering ingepland' },
  { code: '06', label: 'Uitvoering afgewerkt' },
  { code: '07', label: 'Administratie afgewerkt' },
];

/**
 * Fasen die ENKEL in de cockpit bestaan (Teamleader blijft op de basisfase staan).
 * Ze worden in projects.cockpit_phase_code bewaard en vervallen zodra Teamleader de basisfase verlaat.
 *  - 03b: Teamleader staat op 04 "Uitvoering in te plannen"
 *  - 05b: Teamleader staat op 05 "Uitvoering ingepland" (werf loopt, vervolgafspraak in de Planning)
 *  - 06a/06b: Teamleader staat op 06 "Uitvoering afgewerkt" (keuring)
 */
const COCKPIT_PHASES = {
  '03b': { base: '04', label: 'Geleverd, wachten op OK' },
  '05b': { base: '05', label: 'In uitvoering' },
  '06a': { base: '06', label: 'Keuring in te plannen' },
  '06b': { base: '06', label: 'Keuring ingepland' },
};

function phaseByCode(code) {
  return PHASES.find((p) => p.code === code) || null;
}

function phaseIndex(code) {
  return PHASES.findIndex((p) => p.code === code);
}

/** Normaliseert een Teamleader-fasenaam voor tolerante matching (hoofdletters/spaties). */
function normalizeLabel(label) {
  return String(label || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Zoekt de interne fasecode die hoort bij een ruwe Teamleader-fasenaam (milestone/projectGroup titel).
 * Gebruikt eerst de default 1-op-1 mapping, en nadien eventuele aliassen die in de settings
 * geconfigureerd zijn (sectie 5: "Voorzie in Settings een configuratiepagina").
 *
 * @param {string} rawLabel - de exacte titel zoals ze in Teamleader staat
 * @param {Array<{alias:string, code:string}>} configuredAliases - uit phaseMappingStore
 * @returns {string|null} interne fasecode ('01'..'07'), of null als onbekend
 */
/**
 * Groepen/milestones in een Teamleader-project die GEEN fase zijn en genegeerd worden:
 *  - facturatieschijven: een percentage in de naam ("70% na plaatsing en opstart") of de schijven
 *    van het 30/30/30/10-schema ("Bij levering van de materialen", "Na plaatsing van de materialen");
 *  - "Werkbon-uren" (vroegere test met een urenregistratie-app).
 */
function isBillingGroup(title) {
  const t = String(title || '');
  return /\d+\s*%/.test(t)
    || /^\s*werkbon-?\s*uren/i.test(t)
    || /^\s*(bij levering|na plaatsing) van de materialen\s*$/i.test(t)
    // oud sjabloon: "Materialen geleverd" wordt in de praktijk niet afgevinkt; als fase 03 lezen zette
    // reeds geleverde projecten terug op "Wacht op levering". Negeren = gedrag van vóór 30/11.
    || /^\s*materialen geleverd\s*$/i.test(t);
}

/**
 * Projecten die in Teamleader ENKEL facturatieschijven hebben (bv. "30% bij bestelling" +
 * "70% na uitvoering"): die schijven lezen als de gewone doorloop.
 *  - schijf met "bij bestelling"                          -> 01 Bij bestelling
 *  - schijf met "na uitvoering" / "na plaatsing" (+ opstart) -> 06 Uitvoering afgewerkt
 * Andere schijven -> null (genegeerd).
 */
function billingPhaseCode(title) {
  const t = normalizeLabel(title);
  if (/\bbij bestelling\b/.test(t)) return '01';
  if (/\bna (de )?(uitvoering|plaatsing|installatie)\b/.test(t)) return '06';
  return null;
}

function resolvePhaseCode(rawLabel, configuredAliases = []) {
  // facturatieschijven nooit als fase gebruiken, ook niet als ze ooit gekoppeld werden
  if (isBillingGroup(rawLabel)) return null;
  const normalized = normalizeLabel(rawLabel);

  const exact = PHASES.find((p) => normalizeLabel(p.label) === normalized);
  if (exact) return exact.code;

  const aliasHit = configuredAliases.find((a) => normalizeLabel(a.alias) === normalized);
  if (aliasHit) return aliasHit.code;

  return null; // onbekende fase — NIET negeren, apart flaggen (sectie 5)
}

/**
 * deriveCurrentProjectPhase — de centrale functie uit sectie 4 van de spec.
 *
 * Input: een genormaliseerd project-record met:
 *   - phaseHistory: { '01': {done:bool, completedAt:Date|null}, ... '07': {...} }
 *   - teamleaderActivePhaseCode: de fasecode die Teamleader zélf als actief/lopend markeert
 *     (bv. het open/actieve project-group of milestone), of null als dat niet af te leiden is.
 *   - hasUnknownPhase: {label} als Teamleader een fase gebruikt die niet herkend/gealiast is.
 *   - hasLinkedProject: bool
 *
 * Output: { currentPhaseCode, closed, inconsistent, dataIssue }
 *
 * Regels (spec sectie 4):
 *  1. Doorloop de 7 fasen in vaste volgorde.
 *  2. Volledig afgewerkte fasen = voltooid.
 *  3. De eerste niet-voltooide fase is normaal de actuele fase.
 *  4. Als Teamleader expliciet een latere fase actief meldt, gebruik die.
 *  5. Bij inconsistenties: NIET stilzwijgend corrigeren — flaggen.
 */
/** De fasen van één project: alle vaste fasen + de optionele die het project heeft. */
function phasesFor(history) {
  return PHASES.filter((ph) => !ph.optional || (history && history[ph.code]));
}

function deriveCurrentProjectPhase(input) {
  if (!input.hasLinkedProject) {
    return { currentPhaseCode: null, closed: false, inconsistent: false, dataIssue: null, unknown: false };
  }
  if (input.hasUnknownPhase) {
    return {
      currentPhaseCode: null,
      closed: false,
      inconsistent: false,
      dataIssue: null,
      unknown: true,
      unknownLabel: input.hasUnknownPhase.label,
    };
  }

  const history = input.phaseHistory || {};
  // Optionele fasen tellen enkel mee als het project ze effectief heeft.
  // onlyPresentPhases: enkel de fasen die het project heeft (projecten met enkel facturatieschijven)
  const phases = input.onlyPresentPhases ? PHASES.filter((ph) => history[ph.code]) : phasesFor(history);
  const seqIdx = phases.findIndex((ph) => !(history[ph.code] && history[ph.code].done));

  if (seqIdx === -1) {
    // Regel 2: alles voltooid -> project volledig afgewerkt, verdwijnt uit actieve wachtrij
    return { currentPhaseCode: '07', closed: true, inconsistent: false, dataIssue: null, unknown: false };
  }

  const seqCode = phases[seqIdx].code; // Regel 3
  const explicit = input.teamleaderActivePhaseCode;

  if (explicit && explicit !== seqCode) {
    const explicitIdx = phases.findIndex((ph) => ph.code === explicit);
    if (explicitIdx > seqIdx) {
      // Regel 4 + Regel 5: latere fase actief, eerdere fase niet afgevinkt -> inconsistentie
      return {
        currentPhaseCode: explicit,
        closed: false,
        inconsistent: true,
        dataIssue:
          `${phaseByCode(seqCode).label} staat niet als afgerond in Teamleader, ` +
          `terwijl ${phaseByCode(explicit).label} al actief staat.`,
        unknown: false,
      };
    }
    // expliciete fase ligt vóór de sequentiële -> vertrouw de sequentie (data-achterstand in Teamleader-veld)
  }

  // Regel 5: een latere fase staat al op klaar terwijl deze (eerdere) fase nog open staat -> flaggen.
  // Anders verdwijnt het project ongemerkt van het bord zodra deze fase op klaar gaat.
  const laterDone = phases.slice(seqIdx + 1).filter((ph) => history[ph.code] && history[ph.code].done);
  if (laterDone.length) {
    return {
      currentPhaseCode: seqCode,
      closed: false,
      inconsistent: true,
      dataIssue:
        `${phaseByCode(seqCode).label} staat nog open, terwijl ${laterDone.map((ph) => phaseByCode(ph.code).label).join(' en ')} al op klaar ${laterDone.length === 1 ? 'staat' : 'staan'} in Teamleader.`,
      unknown: false,
    };
  }

  return { currentPhaseCode: seqCode, closed: false, inconsistent: false, dataIssue: null, unknown: false };
}

module.exports = { PHASES, COCKPIT_PHASES, phasesFor, phaseByCode, phaseIndex, normalizeLabel, resolvePhaseCode, deriveCurrentProjectPhase, isBillingGroup, billingPhaseCode };
