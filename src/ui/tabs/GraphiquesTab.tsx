/**
 * Onglet Graphiques plein écran (demande Alexis 15/12/2026 : il aime
 * les graphiques, Analyses devenait long). Même période partagée,
 * curseur heure précise de TimeChart, valeurs suspectes exclues
 * comme dans les analyses.
 */
import { useMemo } from 'react';
import type { PeriodId, PeriodSelection } from '../../domain/period';
import {
  mode2Config, type AnalysisFloor, type TrialThresholds,
} from '../../domain/regulation';
import {
  conditionsEntreeInstantaneesRemplies, evaluateMode2, isNightHour,
  type Mode2Config,
} from '../../domain/mode2-rule';
import {
  MARGE_ENTREE_EXT_C, MARGE_ENTREE_SALON_C,
  SEUIL_ENTREE_HR_SALON_PCT, SEUIL_SORTIE_HR_SALON_PCT,
} from '../../domain/seuils';
import { usableValue, type PreparedRow, type QualityReport } from '../../domain/quality';
import {
  formatPreciseTime, ScatterChart, TimeChart, type ChartPoint,
} from '../Charts';
import { PeriodSelector } from '../PeriodSelector';

function chartPoint(r: PreparedRow, field: Parameters<typeof usableValue>[1]): ChartPoint {
  const v = usableValue(r, field);
  return { t: r.record.t, v, excluded: v === null && r.record[field] !== null };
}

const fmtValue = (v: number | null, digits = 1): string =>
  v === null ? 'inconnu' : v.toFixed(digits).replace('.', ',');

/**
 * Raison principale d'un point historique. Sans code saison, une
 * nuit n'est jamais dite bloquée : elle est non évaluable, catégorie
 * distincte de l'ignorance, pas de la prudence. Avec saison connue,
 * la raison réelle du moteur est conservée.
 */
export function historicalPointReason(
  r: PreparedRow, config: Mode2Config,
): { eligible: boolean; reason: string } {
  const conditions = {
    t: r.record.t,
    salonTempC: usableValue(r, 'salonTemp'),
    salonRhPct: usableValue(r, 'salonHumidity'),
    incomingTempC: usableValue(r, 'incomingTemp'),
    incomingRhPct: usableValue(r, 'incomingHumidity'),
    deltaHa: r.psychro.deltaHa,
    seasonCode: r.record.seasonCode,
  };
  const eligible = conditionsEntreeInstantaneesRemplies(conditions, config);
  if (eligible) {
    return { eligible, reason: 'conditions instantanées d’entrée remplies' };
  }
  const decision = evaluateMode2(
    { phase: 'mode1', since: r.record.t }, conditions, config);
  const seasonUnknown = r.record.seasonCode === null
    || ![0, 1, 2].includes(r.record.seasonCode);
  if (isNightHour(r.record.t) && seasonUnknown) {
    const other = decision.reasons.find((reason) =>
      !reason.includes('saison VMI inconnue'));
    return {
      eligible,
      reason: other
        ? `${other} ; nuit non évaluable (saison inconnue)`
        : 'nuit non évaluable (saison inconnue)',
    };
  }
  return { eligible, reason: decision.reasons[0] ?? 'conditions non remplies' };
}

function pointDetail(
  r: PreparedRow, config: Mode2Config, values: string,
): { eligible: boolean; detail: string } {
  const { eligible, reason } = historicalPointReason(r, config);
  return {
    eligible,
    detail: `${formatPreciseTime(r.record.t)} · ${values} · mode relevé `
      + `${r.record.mode ?? 'inconnu'} · conditions instantanées `
      + `${eligible ? 'remplies (point vert quand le graphique les colore)' : 'non remplies'}`
      + ` · raison principale : ${reason}`,
  };
}

const fmtSeuil = (v: number): string =>
  v.toFixed(1).replace(/\.0$/, '').replace('.', ',');

export function GraphiquesTab({
  period, setPeriod, selection, onSelectionChange, availableRange, periodRows,
  analysisFloor, floorExcluded, thresholds, dataLoading,
}: {
  period: PeriodId; setPeriod: (p: PeriodId) => void;
  selection: PeriodSelection;
  onSelectionChange: (selection: PeriodSelection) => void;
  availableRange?: { from: number; to: number } | null | undefined;
  periodRows: { rows: PreparedRow[]; quality: QualityReport };
  /** Plancher d'analyse : explique pourquoi les graphiques peuvent
   * commencer après le début de la plage couverte (relevés mal datés). */
  analysisFloor?: AnalysisFloor | undefined;
  floorExcluded?: number | undefined;
  /** Seuils canoniques de la session, détenus par App. */
  thresholds: TrialThresholds;
  dataLoading?: boolean | undefined;
}): React.JSX.Element {
  const rows = periodRows.rows;
  const config = useMemo(() => mode2Config(thresholds), [thresholds]);
  const salonEntryC = thresholds.minSalonTempC + MARGE_ENTREE_SALON_C;
  const incomingEntryC = thresholds.minOutdoorTempC + MARGE_ENTREE_EXT_C;
  const deltaHaTempPoints = useMemo(() => rows.flatMap((r) => {
    const temp = usableValue(r, 'salonTemp');
    if (temp === null || r.psychro.deltaHa === null) return [];
    const { eligible, detail } = pointDetail(r, config,
      `salon ${fmtValue(temp)} °C / ${fmtValue(usableValue(r, 'salonHumidity'), 0)} % HR, `
      + `entrant P1 ${fmtValue(usableValue(r, 'incomingTemp'))} °C / `
      + `${fmtValue(usableValue(r, 'incomingHumidity'), 0)} % HR, `
      + `ΔHA ${fmtValue(r.psychro.deltaHa, 2)} g/m³`);
    return [{ x: temp, y: r.psychro.deltaHa, highlight: eligible, detail }];
  }), [rows, config]);
  const eligibleCount = deltaHaTempPoints.filter((point) => point.highlight).length;
  return (
    <section aria-label="Graphiques">
      <PeriodSelector period={period} setPeriod={setPeriod}
        selection={selection} onSelectionChange={onSelectionChange}
        availableRange={availableRange} rowsCount={rows.length} />
      {rows.length === 0
        ? <p className="muted">{dataLoading
          ? 'Chargement des données locales…'
          : 'Aucun relevé sur la période : télécharge l’historique ou importe un export VMI+.'}</p>
        : <>
          <p className="muted small">
            Valeurs suspectes (placeholder 20 °C / 50 %, pics isolés) exclues ;
            liaison en pointillés quand elles séparent deux mesures, rupture
            seulement sur vrai trou. Touche un graphique pour l’heure précise,
            une légende pour masquer ou réafficher une série.
            {analysisFloor?.enabled && (floorExcluded ?? 0) > 0
              ? ` Graphiques à partir du ${new Date(`${analysisFloor.date}T00:00:00`).toLocaleDateString('fr-FR')} : ${floorExcluded} relevé(s) antérieur(s), mal daté(s) par l’horloge VMI de l’époque, exclu(s) des graphiques et des analyses mais conservé(s) dans les données — c’est pour ça que la plage couverte dans Historique et Données commence plus tôt. Réglable dans Analyses.`
              : ''}
            {rows.some((r) => r.record.reconstructed)
              ? ` ${rows.filter((r) => r.record.reconstructed).length} date(s) reconstruite(s) (horloge VMI fausse) : heure approximative, décalage inconnu pouvant dépasser une heure.`
              : ''}
          </p>
          <TimeChart title="Humidité relative" unit="%" yMin={0} yMax={100} series={[
            { label: 'Salon', color: 'var(--series-1)', points: rows.map((r) => chartPoint(r, 'salonHumidity')) },
            { label: 'Entrée d’air (P1 documentée)', color: 'var(--series-2)', points: rows.map((r) => chartPoint(r, 'incomingHumidity')) },
            { label: 'Sortie résistances (P0 documentée)', color: 'var(--series-3)', points: rows.map((r) => chartPoint(r, 'probeHumidity')) },
          ]} />
          <TimeChart title="Humidité absolue calculée" unit="g/m³" series={[
            { label: 'Salon', color: 'var(--series-1)', points: rows.map((r) => ({ t: r.record.t, v: r.psychro.haIn, excluded: r.psychro.haIn === null })) },
            { label: 'Entrant', color: 'var(--series-2)', points: rows.map((r) => ({ t: r.record.t, v: r.psychro.haOut, excluded: r.psychro.haOut === null })) },
          ]} />
          <TimeChart title="Températures" unit="°C"
            note="La courbe « Extérieur » en double a été retirée : chez Alexis elle recouvrait exactement l’entrée d’air P1. Le champ brut reste conservé dans les données et les exports."
            series={[
            { label: 'Salon', color: 'var(--series-1)', points: rows.map((r) => chartPoint(r, 'salonTemp')) },
            { label: 'Sortie résistances (P0 documentée)', color: 'var(--series-3)', points: rows.map((r) => chartPoint(r, 'probeTemp')) },
            { label: 'Entrée d’air (P1 documentée)', color: 'var(--series-2)', points: rows.map((r) => chartPoint(r, 'incomingTemp')) },
          ]} />
          <ScatterChart title="Corrélation : écart d’humidité absolue selon la température salon"
            xLabel="Température salon (°C)" yLabel="ΔHA salon − entrant (g/m³)"
            vLine={salonEntryC} hLine={1}
            note={`Chaque point est un relevé, compté un par un, pas pondéré par la durée. Points verts : ${eligibleCount} sur ${deltaHaTempPoints.length}, conditions instantanées d’entrée remplies, hors pause et état courant. Seuils en vigueur : salon au moins ${fmtSeuil(salonEntryC)} °C, HR salon au moins ${SEUIL_ENTREE_HR_SALON_PCT} %, air entrant P1 au moins ${fmtSeuil(incomingEntryC)} °C, ΔHA au moins max(1 ; 0,09 × écart de température) g/m³, hors nuit bloquante. Traits pointillés : salon ${fmtSeuil(salonEntryC)} °C et plancher ΔHA +1 g/m³, le seuil réel de chaque point pouvant être plus haut.`}
            points={deltaHaTempPoints} />
          <ScatterChart title="Corrélation : humidité absolue salon contre entrant" diagonal
            xLabel="HA air entrant (g/m³)" yLabel="HA salon (g/m³)"
            note="Chaque point est un relevé, compté un par un, pas pondéré par la durée. Au-dessus de la diagonale, le salon contient plus d’eau que l’air entrant : ventiler assèche en absolu. En dessous, ventiler humidifie en absolu. Droites pointillées parallèles : ΔHA +1 et −1 g/m³, franchement sec au-dessus, franchement humide en dessous."
            points={rows.flatMap((r) => {
              if (r.psychro.haIn === null || r.psychro.haOut === null) return [];
              const { detail } = pointDetail(r, config,
                `HA salon ${fmtValue(r.psychro.haIn, 2)} g/m³, HA entrant `
                + `${fmtValue(r.psychro.haOut, 2)} g/m³, ΔHA `
                + `${fmtValue(r.psychro.deltaHa, 2)} g/m³`);
              return [{ x: r.psychro.haOut, y: r.psychro.haIn, detail }];
            })} />
          <ScatterChart title="Corrélation : écart d’humidité absolue selon l’humidité salon"
            xLabel="Humidité salon (% HR)" yLabel="ΔHA salon − entrant (g/m³)"
            vLines={[
              { value: SEUIL_SORTIE_HR_SALON_PCT, secondary: true },
              { value: SEUIL_ENTREE_HR_SALON_PCT },
            ]}
            hLine={1}
            note={`Chaque point est un relevé, compté un par un, pas pondéré par la durée. Traits pointillés fins : humidité salon ${SEUIL_SORTIE_HR_SALON_PCT} % sortie ; traits pointillés : ${SEUIL_ENTREE_HR_SALON_PCT} % entrée et plancher ΔHA +1 g/m³, le seuil réel de chaque point pouvant être plus haut. Le bassin favorable est en haut à droite, avec en plus salon au moins ${fmtSeuil(salonEntryC)} °C et air entrant P1 au moins ${fmtSeuil(incomingEntryC)} °C.`}
            points={rows.flatMap((r) => {
              const rh = usableValue(r, 'salonHumidity');
              if (rh === null || r.psychro.deltaHa === null) return [];
              const { detail } = pointDetail(r, config,
                `salon ${fmtValue(usableValue(r, 'salonTemp'))} °C / `
                + `${fmtValue(rh, 0)} % HR, ΔHA `
                + `${fmtValue(r.psychro.deltaHa, 2)} g/m³`);
              return [{ x: rh, y: r.psychro.deltaHa, detail }];
            })} />
          <TimeChart title="Débit rapporté" unit="m³/h" series={[
            { label: 'Débit', color: 'var(--series-1)', points: rows.map((r) => ({ t: r.record.t, v: r.record.airflow })) },
          ]} />
          <TimeChart title="Régime moteur" unit="tr/min" series={[
            { label: 'Tachy', color: 'var(--series-3)', points: rows.map((r) => ({ t: r.record.t, v: r.record.rpm })) },
          ]} />
        </>}
    </section>
  );
}
