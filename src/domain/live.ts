/**
 * Fraîcheur par flux et filtre anti-saut des mesures live (températures et
 * humidités salon / sondes).
 *
 * Référence relue en scrutinant : Vmi2 `measurement-filter.js` (lui-même
 * inspiré de ha-vmi-purevent) et `live-freshness.js`. Repris : seuils de saut
 * 10 °C / 30 points, plages plausibles, confirmation par la valeur suivante,
 * première valeur acceptée d'emblée, une valeur invalide rompt la succession
 * de confirmation. Écarts assumés par rapport à Vmi2 :
 * - tolérance de confirmation = moitié du seuil de saut (5 °C / 15 pts) au
 *   lieu du seuil entier : un escalier de valeurs corrompues (+10 °C à chaque
 *   trame) ne se confirme plus lui-même ; une vraie variation durable se
 *   stabilise et est acceptée au plus tard à la trame suivante.
 * - dimension temporelle (absente de Vmi2) : un saut par rapport à une valeur
 *   acceptée il y a plus de 10 min est une nouvelle base (reconnexion après
 *   des heures, pièce chauffée entre-temps), pas un pic ; une confirmation
 *   en attente expire après 2 min (le polling est de 12 s, suspendu pendant
 *   un transfert d'historique de quelques minutes).
 * - pas d'état « indisponible » après N valeurs invalides (Vmi2) : une valeur
 *   hors plage n'est simplement jamais acceptée, la dernière valeur acceptée
 *   reste affichée et la brute est signalée.
 *
 * Le filtre ne concerne que l'affichage live : il ne touche ni au protocole
 * (réponses au polling), ni à l'historique téléchargé.
 */

export type LiveField =
  | 'roomTemperature' | 'roomHumidity'
  | 'probe1Temperature' | 'probe1Humidity'
  | 'probe2Temperature' | 'probe2Humidity';

export interface LiveFieldSpec {
  label: string;
  unit: '°C' | '%';
  /** Plage physiquement plausible ; hors plage = jamais accepté. */
  min: number;
  max: number;
  /** Saut maximal accepté sans confirmation par rapport à la valeur affichée. */
  maxJump: number;
  /** Écart maximal entre le saut en attente et la valeur qui le confirme. */
  confirmTolerance: number;
}

const temperature = (label: string): LiveFieldSpec => ({
  label, unit: '°C', min: -30, max: 70, maxJump: 10, confirmTolerance: 5,
});
const humidity = (label: string): LiveFieldSpec => ({
  label, unit: '%', min: 0, max: 100, maxJump: 30, confirmTolerance: 15,
});

export const LIVE_FIELDS: Record<LiveField, LiveFieldSpec> = {
  roomTemperature: temperature('température salon'),
  roomHumidity: humidity('humidité salon'),
  probe1Temperature: temperature('température sonde 1'),
  probe1Humidity: humidity('humidité sonde 1'),
  probe2Temperature: temperature('température sonde 2'),
  probe2Humidity: humidity('humidité sonde 2'),
};

/** Au-delà, la valeur acceptée est trop ancienne pour juger un saut. */
export const BASELINE_RESET_MS = 600_000; // 10 min
/** Au-delà, un saut en attente ne peut plus être confirmé (polling : 12 s). */
export const PENDING_WINDOW_MS = 120_000; // 2 min

export interface FieldFilterState {
  /** Dernière valeur acceptée (celle affichée), null si aucune. */
  accepted: number | null;
  acceptedAt: number | null;
  /** Saut écarté en attente de confirmation par une valeur cohérente. */
  pending: number | null;
  pendingAt: number | null;
}

export const initialFieldState = (): FieldFilterState => ({
  accepted: null, acceptedAt: null, pending: null, pendingAt: null,
});

/** Valeur brute écartée par le filtre, conservée pour signalement UI. */
export interface RejectedLiveValue {
  field: LiveField;
  label: string;
  unit: '°C' | '%';
  rawValue: number;
  /** Valeur affichée à la place, null si aucune valeur acceptée pour l'instant. */
  acceptedValue: number | null;
  at: number;
  reason: 'jump' | 'out-of-range';
}

export type FilterDecision = 'accepted' | 'rejected-jump' | 'rejected-out-of-range';

export interface FilterResult {
  state: FieldFilterState;
  decision: FilterDecision;
  /** Valeur à afficher après cette trame (null si rien d'accepté encore). */
  value: number | null;
  rejected: RejectedLiveValue | null;
}

/**
 * Décide, pour un champ, si la valeur candidate remplace la valeur affichée.
 * Fonction pure : l'état d'entrée n'est pas muté.
 */
export function filterLiveField(
  field: LiveField, state: FieldFilterState, candidate: number, at: number,
): FilterResult {
  const spec = LIVE_FIELDS[field];
  const reject = (reason: RejectedLiveValue['reason'], next: FieldFilterState): FilterResult => ({
    state: next,
    decision: reason === 'jump' ? 'rejected-jump' : 'rejected-out-of-range',
    value: state.accepted,
    rejected: {
      field, label: spec.label, unit: spec.unit, rawValue: candidate,
      acceptedValue: state.accepted, at, reason,
    },
  });
  const accept = (): FilterResult => ({
    state: { accepted: candidate, acceptedAt: at, pending: null, pendingAt: null },
    decision: 'accepted', value: candidate, rejected: null,
  });

  if (!Number.isFinite(candidate) || candidate < spec.min || candidate > spec.max) {
    // Une lecture invalide rompt la succession nécessaire pour confirmer un saut.
    return reject('out-of-range', { ...state, pending: null, pendingAt: null });
  }
  if (state.accepted === null) return accept();
  if (Math.abs(candidate - state.accepted) <= spec.maxJump) return accept();
  // Saut franc, mais la référence est ancienne (reconnexion, longue pause) :
  // nouvelle base plutôt que pic — sinon l'affichage resterait figé sur une
  // valeur périmée jusqu'à confirmation, sans bénéfice.
  if (state.acceptedAt !== null && at - state.acceptedAt > BASELINE_RESET_MS) return accept();
  // Variation durable : une valeur cohérente avec le saut en attente le confirme.
  if (state.pending !== null && state.pendingAt !== null
    && at - state.pendingAt <= PENDING_WINDOW_MS
    && Math.abs(candidate - state.pending) <= spec.confirmTolerance) {
    return accept();
  }
  return reject('jump', { ...state, pending: candidate, pendingAt: at });
}

/* ------------------------------------------------------------------ */
/* Fraîcheur par flux                                                  */
/* ------------------------------------------------------------------ */

export type LiveFlux = 'state' | 'room' | 'probes';

/**
 * Seuil heuristique « flux figé » : le polling interroge chaque flux toutes
 * les ~12 s, donc 60 s sans trame alors que connecté = ~5 cycles manqués,
 * nettement anormal. Ne s'applique ni déconnecté, ni pendant un transfert
 * d'historique (polling volontairement suspendu plusieurs minutes).
 */
export const STALE_FLUX_MS = 60_000;

/** Âge lisible d'une dernière trame : « non reçu », « il y a 8 s », … */
export function formatAge(at: number | undefined, now: number): string {
  if (at === undefined || !Number.isFinite(at)) return 'non reçu';
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return `il y a ${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `il y a ${hours} h` : `il y a ${hours} h ${rest} min`;
}

export interface FluxStaleOptions {
  connected: boolean;
  /** Polling suspendu (transfert d'historique) : l'âge est attendu. */
  suspended?: boolean;
  /** Connexion établie à… : un flux jamais reçu depuis > seuil est figé aussi. */
  connectedAt?: number | null;
}

/** Vrai si le flux est anormalement silencieux (voir STALE_FLUX_MS). */
export function isFluxStale(
  at: number | undefined, now: number, options: FluxStaleOptions,
): boolean {
  if (!options.connected || options.suspended) return false;
  const reference = at ?? options.connectedAt ?? undefined;
  if (reference === undefined || !Number.isFinite(reference)) return false;
  return now - reference > STALE_FLUX_MS;
}

/* ------------------------------------------------------------------ */
/* Localisation des sondes filaires                                    */
/* ------------------------------------------------------------------ */

/**
 * Localisations attendues (capture Purevent + doc générique) : 0 et 1
 * pour les deux sondes, 0x08 = emplacement vide. On branche par
 * localisation, pas par emplacement : un emplacement vide ou inconnu
 * ne produit aucune mesure, une permutation est corrigée.
 */
export const EMPTY_PROBE_LOCATION = 0x08;

export interface ProbeReading {
  location: number;
  temperature: number;
  humidity: number;
}

export interface ResolvedProbe {
  /** null = aucune mesure publiable (vide ou localisation inconnue). */
  reading: ProbeReading | null;
  /** Code de localisation reçu pour cet emplacement logique, si vu. */
  seenLocation: number | null;
  status: 'ok' | 'empty' | 'unknown-location' | 'absent';
}

export function resolveProbes(
  slots: readonly ProbeReading[],
): { first: ResolvedProbe; second: ResolvedProbe } {
  const resolve = (expected: number): ResolvedProbe => {
    const match = slots.find((s) => s.location === expected);
    if (match) return { reading: match, seenLocation: expected, status: 'ok' };
    const empty = slots.find((s) => s.location === EMPTY_PROBE_LOCATION);
    // Emplacement vide vu mais impossible de savoir lequel des deux :
    // on le signale sans inventer de mesure.
    if (empty && slots.length <= 2) {
      return { reading: null, seenLocation: EMPTY_PROBE_LOCATION, status: 'empty' };
    }
    const unknown = slots.find((s) => s.location !== 0 && s.location !== 1);
    if (unknown) {
      return { reading: null, seenLocation: unknown.location, status: 'unknown-location' };
    }
    return { reading: null, seenLocation: null, status: 'absent' };
  };
  return { first: resolve(0), second: resolve(1) };
}
