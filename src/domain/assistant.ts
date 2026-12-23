/**
 * Assistant / accueil décisionnel : synthèse prudente à partir des analyses
 * déjà calculées (période, qualité, hebdomadaire) et de quelques statistiques
 * récentes. Fonction pure, aucun accès matériel, aucune commande.
 *
 * Reprise sélective de Vmi2 (assistant-summary.js, dashboard-summary.js)
 * après scrutin : sont EXCLUS les conseils saisonniers, toute « vitesse
 * optimale », les constantes codées en dur de la maison (volume, débit de
 * référence) et toute recommandation de réglage chiffrée. Restent des
 * constats descriptifs chiffrés, des seuils heuristiques étiquetés comme
 * tels et un niveau de confiance dérivé de la couverture et de la qualité.
 */
import { DELTA_HA_THRESHOLD, periodVerdict, type PeriodAnalysis, type WeeklyDiagnostic } from './analysis';
import type { QualityReport } from './quality';
import type { VmiRecord } from './records';
import { median } from './statistics';

/** Plage HR salon de repère : heuristique de confort usuelle, pas une norme
 * ni une consigne. Toujours étiquetée comme telle dans les textes produits. */
export const RH_HEURISTIC_LOW = 40;
export const RH_HEURISTIC_HIGH = 60;
/** Au-delà, les constats décrivent le passé plutôt que la situation actuelle. */
export const STALE_WATCH_MS = 48 * 3_600_000;
export const STALE_OLD_MS = 7 * 86_400_000;

export type AssistantState = 'ok' | 'watch' | 'insufficient';
export type AssistantConfidence = 'faible' | 'modérée' | 'élevée';
export type AssistantFindingLevel = 'ok' | 'info' | 'watch';

export interface AssistantFinding {
  level: AssistantFindingLevel;
  title: string;
  detail: string;
}

export interface AssistantInput {
  period: PeriodAnalysis;
  quality: QualityReport;
  weekly: WeeklyDiagnostic;
  /** Horodatage (ms) du dernier relevé connu ; dérivé de `records` si absent. */
  latestAt?: number | null;
  /** HR salon récente (%, médiane conseillée sur ~24 h, valeurs nettoyées) ;
   * dérivée de `records` si absente. */
  recentSalonRh?: number | null;
  /** Indice brut du programme filtre (%), décompte programmé rapporté
   * par la VMI, pas un encrassement mesuré ; dérivé de `records` si absent. */
  filterIndexPct?: number | null;
  /** Derniers relevés (ou historique) pour dériver les trois stats ci-dessus
   * quand elles ne sont pas fournies explicitement. */
  records?: readonly VmiRecord[];
  /** Instant de référence (ms), injectable pour les tests. */
  now?: number;
}

export interface AssistantSummary {
  headline: string;
  state: AssistantState;
  confidence: AssistantConfidence;
  findings: AssistantFinding[];
  watch: string[];
  method: string;
}

const fmt = (value: number, digits = 1): string =>
  value.toFixed(digits).replace('.', ',');
const signed = (value: number, digits = 2): string =>
  `${value > 0 ? '+' : ''}${fmt(value, digits)}`;
const pct = (share: number): string => `${Math.round(share * 100)} %`;

function ageLabel(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours < 1) return 'moins d’1 h';
  if (hours < 48) return `${fmt(hours, hours < 10 ? 1 : 0)} h`;
  return `${fmt(hours / 24, 1)} j`;
}

/** Placeholder suspect, même règle que quality.ts (≥ 2 sondes à 20 °C/50 %). */
function isPlaceholder(r: VmiRecord): boolean {
  return [
    [r.salonTemp, r.salonHumidity],
    [r.probeTemp, r.probeHumidity],
    [r.incomingTemp, r.incomingHumidity],
  ].filter(([t, h]) => t === 20 && h === 50).length >= 2;
}

interface DerivedStats {
  latestAt: number | null;
  recentSalonRh: number | null;
  filterIndexPct: number | null;
}

function deriveFromRecords(records: readonly VmiRecord[]): DerivedStats {
  let latestAt: number | null = null;
  let filterIndexPct: number | null = null;
  let filterAt = -Infinity;
  for (const r of records) {
    if (latestAt === null || r.t > latestAt) latestAt = r.t;
    if (r.filterIndexPct !== null && r.t >= filterAt) {
      filterIndexPct = r.filterIndexPct;
      filterAt = r.t;
    }
  }
  // HR récente : médiane des relevés plausibles des 24 h précédant le dernier
  // relevé, placeholders exclus ; au moins 3 valeurs, sinon pas de stat
  // (un relevé isolé ne décrit pas une tendance).
  let recentSalonRh: number | null = null;
  if (latestAt !== null) {
    const values = records
      .filter((r) => r.t > latestAt! - 86_400_000 && r.t <= latestAt!
        && r.salonHumidity !== null && r.salonHumidity >= 0 && r.salonHumidity <= 100
        && !isPlaceholder(r))
      .map((r) => r.salonHumidity!);
    if (values.length >= 3) recentSalonRh = median(values);
  }
  return { latestAt, recentSalonRh, filterIndexPct };
}

const CONFIDENCE_ORDER: AssistantConfidence[] = ['faible', 'modérée', 'élevée'];

function downgrade(confidence: AssistantConfidence): AssistantConfidence {
  const index = CONFIDENCE_ORDER.indexOf(confidence);
  return CONFIDENCE_ORDER[Math.max(0, index - 1)]!;
}

export function buildAssistantSummary(input: AssistantInput): AssistantSummary {
  const { period, quality, weekly } = input;
  const now = input.now ?? Date.now();
  const derived = deriveFromRecords(input.records ?? []);
  const latestAt = input.latestAt !== undefined ? input.latestAt : derived.latestAt;
  const recentSalonRh = input.recentSalonRh !== undefined
    ? input.recentSalonRh : derived.recentSalonRh;
  const filterIndexPct = input.filterIndexPct !== undefined
    ? input.filterIndexPct : derived.filterIndexPct;

  const findings: AssistantFinding[] = [];
  const watch: string[] = [];

  const observed = period.observedMs;
  const dryingShare = observed > 0 ? period.dryingMs / observed : null;
  const humidifyingShare = observed > 0 ? period.humidifyingMs / observed : null;
  const neutralShare = observed > 0 ? period.neutralMs / observed : null;
  const gapShare = observed + period.gapMs > 0
    ? period.gapMs / (observed + period.gapMs) : null;
  const usableShare = quality.total > 0 ? quality.usablePairs / quality.total : null;
  const ageMs = latestAt !== null ? now - latestAt : null;

  const insufficient = period.coverage === 'faible'
    || quality.total === 0 || quality.usablePairs === 0
    || period.medianDeltaHa === null || observed <= 0;

  // --- Régime hygrométrique -------------------------------------------------
  const sharedVerdict = periodVerdict({
    coverage: period.coverage, dryingShare, humidifyingShare, neutralShare,
    gapShare, medianDeltaHa: period.medianDeltaHa,
  });
  const dryingDominant = sharedVerdict.code === 'drying';
  const humidifyingDominant = sharedVerdict.code === 'humidifying';
  if (period.medianDeltaHa !== null && dryingShare !== null
    && humidifyingShare !== null && neutralShare !== null) {
    findings.push({
      level: dryingDominant ? 'ok' : 'info',
      title: dryingDominant
        ? 'Air apporté plutôt asséchant sur la période'
        : humidifyingDominant
          ? 'Air entrant souvent plus humide que l’intérieur'
          : 'Air apporté mixte sur la période',
      detail: `ΔHA médian pondéré (salon − air entrant) : ${signed(period.medianDeltaHa)} g/m³ ; `
        + `durées observées : asséchant ${pct(dryingShare)}, `
        + `humidifiant ${pct(humidifyingShare)}, neutre ${pct(neutralShare)} `
        + `(seuil ±${fmt(DELTA_HA_THRESHOLD, 0)} g/m³, de l’ordre de l’incertitude des sondes). `
        + sharedVerdict.text,
    });
  } else {
    findings.push({
      level: 'info',
      title: 'Régime hygrométrique indéterminé',
      detail: 'Pas assez de paires salon / air entrant exploitables pour '
        + 'calculer un ΔHA médian sur la période.',
    });
  }
  if (humidifyingDominant) {
    watch.push('Quand l’air entrant est plus humide en valeur absolue que '
      + 'l’intérieur, ventiler davantage ne garantit pas d’assécher : suivre '
      + 'l’évolution intérieure en regard des conditions extérieures plutôt '
      + 'que d’attendre un effet automatique.');
  }

  // --- HR salon vs plage heuristique ----------------------------------------
  const medianRh = period.medianSalonRh;
  const rhHighDurable = medianRh !== null && medianRh > RH_HEURISTIC_HIGH
    && recentSalonRh !== null && recentSalonRh > RH_HEURISTIC_HIGH;
  const rhLowDurable = medianRh !== null && medianRh < RH_HEURISTIC_LOW
    && recentSalonRh !== null && recentSalonRh < RH_HEURISTIC_LOW;
  const rhHighPeriod = medianRh !== null && medianRh > RH_HEURISTIC_HIGH;
  const rhLowPeriod = medianRh !== null && medianRh < RH_HEURISTIC_LOW;
  const rhRangeLabel = `plage heuristique ${RH_HEURISTIC_LOW}–${RH_HEURISTIC_HIGH} % `
    + '(repère de confort usuel, pas une norme ni une consigne)';
  if (medianRh !== null || recentSalonRh !== null) {
    const figures = [
      medianRh !== null ? `médiane de période ${fmt(medianRh, 0)} %` : null,
      recentSalonRh !== null ? `récente (24 h) ${fmt(recentSalonRh, 0)} %` : null,
    ].filter((part): part is string => part !== null).join(' ; ');
    if (rhHighDurable || rhLowDurable) {
      findings.push({
        level: 'watch',
        title: rhHighDurable
          ? 'Humidité du salon durablement au-dessus du repère'
          : 'Humidité du salon durablement sous le repère',
        detail: `HR salon : ${figures}, ${rhHighDurable ? 'au-dessus' : 'sous'} la `
          + `${rhRangeLabel}, sur la période comme sur les dernières 24 h. `
          + 'Constat descriptif : il ne désigne ni une cause ni une panne.',
      });
    } else if (rhHighPeriod || rhLowPeriod) {
      findings.push({
        level: 'info',
        title: rhHighPeriod
          ? 'Humidité du salon au-dessus du repère sur la période'
          : 'Humidité du salon sous le repère sur la période',
        detail: `HR salon : ${figures}, à comparer à la ${rhRangeLabel}. `
          + 'La valeur récente ne confirme pas (ou pas encore) une tendance durable.',
      });
    } else {
      findings.push({
        level: 'ok',
        title: 'Humidité du salon dans le repère usuel',
        detail: `HR salon : ${figures}, dans la ${rhRangeLabel}.`,
      });
    }
  }
  if (rhHighDurable) {
    watch.push('Suivre si la HR salon reste au-dessus de '
      + `${RH_HEURISTIC_HIGH} % plusieurs jours, et regarder les apports `
      + 'd’humidité (douches, cuisson, séchage du linge) et d’éventuelles '
      + 'traces de condensation avant toute conclusion sur l’installation.');
  }
  if (rhLowDurable) {
    watch.push('Suivre si la HR salon reste sous '
      + `${RH_HEURISTIC_LOW} % plusieurs jours et le ressenti de confort ; `
      + 'une HR basse peut aussi venir d’une température intérieure élevée.');
  }

  // --- Tendance hebdomadaire --------------------------------------------------
  findings.push({
    level: 'info',
    title: 'Tendance hebdomadaire',
    detail: (weekly.deltaHaChange !== null
      ? `ΔHA médian : ${signed(weekly.deltaHaChange)} g/m³ d’une semaine à `
        + `l’autre (${weekly.current.length} j contre ${weekly.previous.length} j `
        + 'exploitables). '
      : '')
      + weekly.statement,
  });
  if (weekly.deltaHaChange !== null && weekly.deltaHaChange <= -0.8
    && weekly.current.length >= 3 && weekly.previous.length >= 3 && rhHighPeriod) {
    watch.push('La baisse hebdomadaire du ΔHA combinée à une HR salon déjà '
      + 'haute mérite un suivi sur les prochains jours : constater si la HR '
      + 'intérieure suit ou se stabilise.');
  }

  // --- Qualité / couverture ---------------------------------------------------
  const qualityIssues = quality.placeholders + quality.spikes + quality.implausible;
  const qualityWeak = usableShare !== null && usableShare < 0.5;
  findings.push({
    level: period.coverage === 'faible' || qualityWeak ? 'watch' : 'info',
    title: `Couverture ${period.coverage}, qualité des données`,
    detail: `${period.pairs} paire(s) exploitable(s) sur ${period.days} jour(s), `
      + `${quality.total} relevé(s) au total`
      + (usableShare !== null ? ` (${pct(usableShare)} de paires exploitables)` : '')
      + (gapShare !== null && period.gapMs > 0
        ? ` ; lacunes ${fmt(period.gapMs / 3_600_000)} h (${pct(gapShare)} du temps couvert par les relevés)`
        : '')
      + ` ; ${quality.placeholders} placeholder(s) suspect(s), ${quality.spikes} pic(s) `
      + `isolé(s), ${quality.implausible} valeur(s) implausible(s) exclue(s) par champ.`,
  });
  if (period.coverage === 'faible') {
    watch.push('Accumuler plusieurs jours de relevés exploitables avant de '
      + 'tirer une conclusion : la couverture actuelle est faible.');
  } else if (qualityIssues > 0 && quality.total > 0
    && qualityIssues / quality.total > 0.1) {
    watch.push('Vérifier si les valeurs suspectes (placeholders, pics, '
      + 'implausibles) se répètent : isolées, elles ne prouvent pas un défaut '
      + 'de sonde.');
  }

  // --- Fraîcheur des données --------------------------------------------------
  const stale = ageMs !== null && ageMs > STALE_WATCH_MS;
  const veryStale = ageMs !== null && ageMs > STALE_OLD_MS;
  if (latestAt === null) {
    findings.push({
      level: 'watch',
      title: 'Aucun relevé daté',
      detail: 'Aucun horodatage de relevé disponible : impossible de dater '
        + 'les constats ci-dessus.',
    });
    watch.push('Télécharger l’historique ou importer un export pour dater '
      + 'et alimenter l’analyse.');
  } else if (ageMs !== null && ageMs < 0) {
    findings.push({
      level: 'watch',
      title: 'Dernier relevé daté dans le futur',
      detail: `Le dernier relevé est daté ${ageLabel(-ageMs)} dans le futur : `
        + 'horloge de la VMI ou dates reconstruites à vérifier avant de '
        + 'dater les constats.',
    });
    watch.push('Vérifier l’horloge de la VMI : des dates futures faussent '
      + 'la lecture temporelle des relevés.');
  } else if (ageMs !== null) {
    findings.push({
      level: stale ? 'watch' : 'ok',
      title: stale ? 'Données anciennes' : 'Données récentes',
      detail: `Dernier relevé il y a ${ageLabel(ageMs)}`
        + (stale
          ? ' : les constats décrivent la période analysée, pas forcément la situation actuelle.'
          : '.'),
    });
    if (stale) {
      watch.push('Resynchroniser l’historique avant de décider : le dernier '
        + `relevé date d’il y a ${ageLabel(ageMs)}.`);
    }
  }

  // --- Filtre (programme en décompte de jours, pas une mesure) --------------
  if (filterIndexPct !== null) {
    findings.push({
      level: 'info',
      title: 'Programme filtre (décompte, pas une mesure)',
      detail: `${fmt(filterIndexPct, 0)} % (indice brut de l’historique VMI). `
        + 'Le programme filtre est un décompte de jours programmable '
        + '(6 mois ou 1 an selon le jugement sur la pollution de l’air), '
        + 'pas un encrassement mesuré : valeur sans verdict, à confronter '
        + 'à l’état visuel du filtre et à la tendance PWM/régime/pression.',
    });
  }

  // --- Confiance ---------------------------------------------------------------
  let confidence: AssistantConfidence = insufficient ? 'faible' : period.coverage;
  if (qualityWeak) confidence = downgrade(confidence);
  if (gapShare !== null && gapShare > 0.5) confidence = downgrade(confidence);
  if (quality.total > 0 && quality.placeholders / quality.total > 0.2) {
    confidence = downgrade(confidence);
  }
  if (stale && !veryStale) confidence = downgrade(confidence);
  if (veryStale || latestAt === null || (ageMs !== null && ageMs < 0)) {
    confidence = 'faible';
  }

  // --- État global et titre ------------------------------------------------------
  const hasWatchFinding = findings.some((f) => f.level === 'watch');
  const state: AssistantState = insufficient ? 'insufficient'
    : hasWatchFinding ? 'watch' : 'ok';
  let headline: string;
  if (state === 'insufficient') {
    headline = 'Données insuffisantes pour conclure';
  } else if (rhHighDurable) {
    headline = 'Humidité du salon durablement élevée : à surveiller';
  } else if (rhLowDurable) {
    headline = 'Humidité du salon durablement basse : à surveiller';
  } else if (stale) {
    headline = 'Constats à jour de la période, mais données anciennes';
  } else if (state === 'watch') {
    headline = 'Points de vigilance sur la période analysée';
  } else if (dryingDominant) {
    headline = 'Air apporté plutôt asséchant, aucun signal prioritaire';
  } else {
    headline = 'Aucun signal prioritaire sur la période analysée';
  }

  if (watch.length === 0) {
    watch.push('Continuer à observer l’évolution de la HR salon sur '
      + 'plusieurs jours plutôt qu’un relevé isolé.');
  }

  const method = 'Méthode et limites : constats descriptifs calculés à partir '
    + 'des analyses existantes (interpolation ΔHA bornée à 2 h, trous jamais '
    + `extrapolés ; seuil ΔHA ±${fmt(DELTA_HA_THRESHOLD, 0)} g/m³ et plage HR `
    + `${RH_HEURISTIC_LOW}–${RH_HEURISTIC_HIGH} % : seuils heuristiques, de `
    + 'l’ordre de l’incertitude des sondes et du repère de confort usuel, '
    + 'pas des normes). La confiance dérive de la couverture, de la part de '
    + 'paires exploitables, des lacunes et de l’ancienneté du dernier relevé. '
    + 'Météo, occupation et apports d’humidité ne sont pas neutralisés : '
    + 'aucune causalité, aucun diagnostic de panne et aucune recommandation '
    + 'de réglage ne sont produits. La HR « salon » vient de l’assistant '
    + 'supposé de la VMI.';

  return { headline, state, confidence, findings, watch, method };
}
