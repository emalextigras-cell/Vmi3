/**
 * Qualité des données — repris de Vmi2 (data-quality.js) avec corrections :
 * exclusion par champ (pas du relevé entier), plages par sonde, placeholder
 * étiqueté « suspect » avec compteur, jamais preuve de panne.
 * Les valeurs brutes ne sont jamais réécrites.
 */
import type { VmiRecord } from './records';
import { psychroPair, type PsychroPair } from './psychrometry';

export interface PreparedRow {
  record: VmiRecord;
  psychro: PsychroPair;
  /** Champs exclus pour ce relevé (pic/plausibilité), le reste est gardé. */
  excludedFields: string[];
  placeholder: boolean;
}

export interface QualityReport {
  total: number;
  usablePairs: number;
  placeholders: number;
  spikes: number;
  implausible: number;
  coverage: Record<string, number>;
}

type TempField = 'salonTemp' | 'probeTemp' | 'incomingTemp' | 'outdoorTemp';
type HumField = 'salonHumidity' | 'probeHumidity' | 'incomingHumidity';

const TEMP_RANGES: Record<TempField, [number, number]> = {
  salonTemp: [-10, 45],
  probeTemp: [-30, 80], // sortie résistances : peut être chaude
  incomingTemp: [-30, 50],
  outdoorTemp: [-40, 55],
};

function isPlaceholder(r: VmiRecord): boolean {
  // Placeholder complet ou partiel : au moins deux sondes exactement à
  // 20 °C / 50 % (observé sur données réelles, une sonde restait valide).
  const pairs = [
    [r.salonTemp, r.salonHumidity],
    [r.probeTemp, r.probeHumidity],
    [r.incomingTemp, r.incomingHumidity],
  ].filter(([t, h]) => t === 20 && h === 50).length;
  return pairs >= 2;
}

/** Pic isolé : écart fort aux deux voisins, voisins stables. L'historique
 * BLE d'Alexis est espacé d'environ 50 min : borne à 75 min de chaque
 * côté, sinon la détection ne s'active presque jamais. Les seuils
 * restent très forts (12 °C / 30 points) pour ne pas exclure une vraie
 * chauffe entre relevés espacés. */
function spikeFields(records: VmiRecord[], index: number): string[] {
  const prev = records[index - 1];
  const current = records[index]!;
  const next = records[index + 1];
  if (!prev || !next) return [];
  if (current.t - prev.t > 75 * 60_000 || next.t - current.t > 75 * 60_000) return [];
  const fields: string[] = [];
  const check = (field: TempField | HumField, jump: number, stability: number): void => {
    const a = prev[field];
    const b = current[field];
    const c = next[field];
    if (a === null || b === null || c === null) return;
    if (Math.abs(b - a) >= jump && Math.abs(b - c) >= jump && Math.abs(c - a) <= stability) {
      fields.push(field);
    }
  };
  for (const f of Object.keys(TEMP_RANGES) as TempField[]) check(f, 12, 3);
  for (const f of ['salonHumidity', 'probeHumidity', 'incomingHumidity'] as HumField[]) {
    check(f, 30, 8);
  }
  return fields;
}

/**
 * Valeur affichable d'un champ pour un relevé préparé : null si le relevé
 * est un placeholder suspect ou si le champ a été exclu (pic/implausible).
 * Les graphiques doivent passer par ici, jamais par la valeur brute,
 * sinon les placeholders 20 °C / 50 % dessinent de faux pics.
 */
export function usableValue(
  row: PreparedRow, field: TempField | HumField,
): number | null {
  return row.placeholder || row.excludedFields.includes(field)
    ? null : row.record[field];
}

export function prepareRows(records: VmiRecord[]): { rows: PreparedRow[]; quality: QualityReport } {
  const sorted = [...records].sort((a, b) => a.t - b.t);
  const rows: PreparedRow[] = [];
  let placeholders = 0;
  let spikes = 0;
  let implausible = 0;
  const coverageCounts: Record<string, number> = {};
  const coverageFields = ['salonTemp', 'salonHumidity', 'incomingTemp', 'incomingHumidity',
    'probeTemp', 'probeHumidity', 'airflow', 'rpm'] as const;

  sorted.forEach((record, index) => {
    const placeholder = isPlaceholder(record);
    if (placeholder) placeholders++;
    const excluded = new Set<string>(spikeFields(sorted, index));
    if (excluded.size > 0) spikes++;
    for (const [field, [min, max]] of Object.entries(TEMP_RANGES) as [TempField, [number, number]][]) {
      const value = record[field];
      if (value !== null && (value < min || value > max)) { excluded.add(field); implausible++; }
    }
    for (const field of ['salonHumidity', 'probeHumidity', 'incomingHumidity'] as HumField[]) {
      const value = record[field];
      if (value !== null && (value < 0 || value > 100)) { excluded.add(field); implausible++; }
    }
    for (const field of coverageFields) {
      // Couverture = présent ET non exclu, placeholder compris (comme
      // l'UI l'annonce) : un placeholder ne compte dans aucun champ.
      if (!placeholder && record[field] !== null && !excluded.has(field)) {
        coverageCounts[field] = (coverageCounts[field] ?? 0) + 1;
      }
    }
    const usable = (field: TempField | HumField): number | null =>
      placeholder || excluded.has(field) ? null : record[field];
    rows.push({
      record,
      placeholder,
      excludedFields: [...excluded],
      psychro: psychroPair(
        usable('salonTemp'), usable('salonHumidity'),
        usable('incomingTemp'), usable('incomingHumidity')),
    });
  });

  const coverage: Record<string, number> = {};
  for (const field of coverageFields) {
    coverage[field] = sorted.length ? (coverageCounts[field] ?? 0) / sorted.length : 0;
  }
  return {
    rows,
    quality: {
      total: sorted.length,
      usablePairs: rows.filter((r) => r.psychro.deltaHa !== null).length,
      placeholders, spikes, implausible, coverage,
    },
  };
}
