/**
 * Vue d'ensemble des données — résumé pur disponibilité / qualité /
 * provenance, sans dépendance UI. Repris sélectivement de Vmi2
 * (`data-overview.js`) : un inconnu reste `null`, jamais assimilé à 0
 * ni à une source absente ; les relevés ne sont jamais modifiés.
 *
 * L'appelant fournit ce qu'il a déjà calculé (typiquement dans App) :
 * - `records` : relevés éligibles fusionnés (`allRecords.eligible`) ;
 * - `quality` : rapport qualité sur **ces mêmes relevés**
 *   (`prepareRows(allRecords.eligible).quality`), pas sur la période ;
 * - `conflicts` / `duplicates` : compteurs de `mergeRecords` ;
 * - `archiveCount` : nombre d'archives sources connues.
 * Tout champ omis ressort en `null` dans le résumé : à l'UI d'afficher
 * alors ce qu'elle connaît par ailleurs, sans inventer.
 */
import { recordsTimeRange } from './period';
import type { QualityReport } from './quality';
import type { VmiRecord } from './records';

export interface DataOverviewInput {
  records?: readonly VmiRecord[];
  quality?: QualityReport | null;
  archiveCount?: number | null;
  conflicts?: number | null;
  duplicates?: number | null;
}

export interface DataOverview {
  /** Relevés éligibles fusionnés, `null` si non fournis. */
  count: number | null;
  /** Plage couverte (ms, inclusive), `null` si aucun relevé daté fourni. */
  from: number | null;
  to: number | null;
  /**
   * Répartition par source **après fusion** par horodatage : un doublon
   * BLE/import fusionné ne compte que pour la source retenue, la somme
   * vaut donc `count`, pas le total brut reçu.
   */
  bySource: { ble: number; import: number } | null;
  /** Relevés à date reconstruite (horloge VMI fausse). */
  reconstructed: number | null;
  quality: QualityReport | null;
  archiveCount: number | null;
  /** Groupes contradictoires exclus à la fusion (voir mergeRecords). */
  conflicts: number | null;
  duplicates: number | null;
}

export function buildDataOverview(input: DataOverviewInput = {}): DataOverview {
  const records = input.records;
  const range = records ? recordsTimeRange(records) : null;
  return {
    count: records ? records.length : null,
    from: range?.from ?? null,
    to: range?.to ?? null,
    bySource: records
      ? {
        ble: records.filter((r) => r.source === 'ble').length,
        import: records.filter((r) => r.source === 'import').length,
      }
      : null,
    reconstructed: records ? records.filter((r) => r.reconstructed).length : null,
    quality: input.quality ?? null,
    archiveCount: input.archiveCount ?? null,
    conflicts: input.conflicts ?? null,
    duplicates: input.duplicates ?? null,
  };
}

/** Libellés fr-FR des champs de couverture de `QualityReport.coverage`. */
export const COVERAGE_FIELD_LABELS: Record<string, string> = {
  salonTemp: 'Température salon',
  salonHumidity: 'Humidité salon',
  incomingTemp: 'Température entrée d’air P1 documentée',
  incomingHumidity: 'Humidité entrée d’air P1 documentée',
  probeTemp: 'Température sortie résistances P0 documentée',
  probeHumidity: 'Humidité sortie résistances P0 documentée',
  airflow: 'Débit',
  rpm: 'Régime moteur',
};

export interface CoverageEntry {
  field: string;
  label: string;
  /** Part de relevés où le champ est présent et non exclu, 0..1. */
  ratio: number;
}

/**
 * Couverture par champ, ordre stable (champs connus dans l'ordre de
 * `COVERAGE_FIELD_LABELS`, puis champs inconnus tels quels), ratios
 * bornés à [0, 1] et non finis écartés.
 */
export function coverageEntries(quality: QualityReport): CoverageEntry[] {
  const known = Object.keys(COVERAGE_FIELD_LABELS)
    .filter((field) => field in quality.coverage);
  const unknown = Object.keys(quality.coverage)
    .filter((field) => !(field in COVERAGE_FIELD_LABELS));
  return [...known, ...unknown]
    .filter((field) => Number.isFinite(quality.coverage[field]))
    .map((field) => ({
      field,
      label: COVERAGE_FIELD_LABELS[field] ?? field,
      ratio: Math.min(1, Math.max(0, quality.coverage[field] ?? 0)),
    }));
}
