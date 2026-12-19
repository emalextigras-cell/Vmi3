/**
 * Onglet Graphiques plein écran (demande Alexis 15/12/2026 : il aime
 * les graphiques, Analyses devenait long). Même période partagée,
 * curseur heure précise de TimeChart, valeurs suspectes exclues
 * comme dans les analyses.
 */
import { useMemo } from 'react';
import type { PeriodId, PeriodSelection } from '../../domain/period';
import {
  loadThresholds, mode2Config, type AnalysisFloor,
} from '../../domain/regulation';
import { conditionsEntreeInstantaneesRemplies } from '../../domain/mode2-rule';
import {
  MARGE_ENTREE_EXT_C, MARGE_ENTREE_SALON_C,
  SEUIL_ENTREE_HR_SALON_PCT, SEUIL_SORTIE_HR_SALON_PCT,
} from '../../domain/seuils';
import { usableValue, type PreparedRow, type QualityReport } from '../../domain/quality';
import { ScatterChart, TimeChart, type ChartPoint } from '../Charts';
import { PeriodSelector } from '../PeriodSelector';

function chartPoint(r: PreparedRow, field: Parameters<typeof usableValue>[1]): ChartPoint {
  const v = usableValue(r, field);
  return { t: r.record.t, v, excluded: v === null && r.record[field] !== null };
}

const fmtSeuil = (v: number): string =>
  v.toFixed(1).replace(/\.0$/, '').replace('.', ',');

export function GraphiquesTab({
  period, setPeriod, selection, onSelectionChange, availableRange, periodRows,
  analysisFloor, floorExcluded,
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
}): React.JSX.Element {
  const rows = periodRows.rows;
  // Même source stockée que le planificateur et le verdict frais :
  // pas de jeu de seuils séparé pour les graphiques.
  const thresholds = useMemo(() => loadThresholds(), []);
  const config = useMemo(() => mode2Config(thresholds), [thresholds]);
  const salonEntryC = thresholds.minSalonTempC + MARGE_ENTREE_SALON_C;
  const incomingEntryC = thresholds.minOutdoorTempC + MARGE_ENTREE_EXT_C;
  const deltaHaTempPoints = useMemo(() => rows.flatMap((r) => {
    const temp = usableValue(r, 'salonTemp');
    if (temp === null || r.psychro.deltaHa === null) return [];
    return [{
      x: temp,
      y: r.psychro.deltaHa,
      highlight: conditionsEntreeInstantaneesRemplies({
        t: r.record.t,
        salonTempC: temp,
        salonRhPct: usableValue(r, 'salonHumidity'),
        incomingTempC: usableValue(r, 'incomingTemp'),
        incomingRhPct: usableValue(r, 'incomingHumidity'),
        deltaHa: r.psychro.deltaHa,
        seasonCode: r.record.seasonCode,
      }, config),
    }];
  }), [rows, config]);
  const eligibleCount = deltaHaTempPoints.filter((point) => point.highlight).length;
  return (
    <section role="tabpanel" aria-label="Graphiques">
      <PeriodSelector period={period} setPeriod={setPeriod}
        selection={selection} onSelectionChange={onSelectionChange}
        availableRange={availableRange} rowsCount={rows.length} />
      {rows.length === 0
        ? <p className="muted">Aucun relevé sur la période : télécharge l’historique ou importe un export VMI+.</p>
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
          <TimeChart title="Températures" unit="°C" series={[
            { label: 'Salon', color: 'var(--series-1)', points: rows.map((r) => chartPoint(r, 'salonTemp')) },
            { label: 'Sortie résistances (P0 documentée)', color: 'var(--series-3)', points: rows.map((r) => chartPoint(r, 'probeTemp')) },
            { label: 'Entrée d’air (P1 documentée)', color: 'var(--series-2)', points: rows.map((r) => chartPoint(r, 'incomingTemp')) },
            { label: 'Extérieur', color: 'var(--series-4)', points: rows.map((r) => chartPoint(r, 'outdoorTemp')) },
          ]} />
          <ScatterChart title="Corrélation : écart d’humidité absolue selon la température salon"
            xLabel="Température salon (°C)" yLabel="ΔHA salon − entrant (g/m³)"
            vLine={salonEntryC} hLine={1}
            note={`Chaque point est un relevé, compté un par un, pas pondéré par la durée. Points verts : ${eligibleCount} sur ${deltaHaTempPoints.length}, conditions instantanées d’entrée remplies, hors pause et état courant. Seuils en vigueur : salon au moins ${fmtSeuil(salonEntryC)} °C, HR salon au moins ${SEUIL_ENTREE_HR_SALON_PCT} %, air entrant P1 au moins ${fmtSeuil(incomingEntryC)} °C, ΔHA au moins max(1 ; 0,09 × écart de température) g/m³, hors nuit bloquante. Traits pointillés : salon ${fmtSeuil(salonEntryC)} °C et plancher ΔHA +1 g/m³, le seuil réel de chaque point pouvant être plus haut.`}
            points={deltaHaTempPoints} />
          <ScatterChart title="Corrélation : humidité absolue salon contre entrant" diagonal
            xLabel="HA air entrant (g/m³)" yLabel="HA salon (g/m³)"
            note="Chaque point est un relevé, compté un par un, pas pondéré par la durée. Au-dessus de la diagonale, le salon contient plus d’eau que l’air entrant : ventiler assèche en absolu. En dessous, ventiler humidifie en absolu. Droites pointillées parallèles : ΔHA +1 et −1 g/m³, franchement sec au-dessus, franchement humide en dessous."
            points={rows.flatMap((r) => r.psychro.haIn !== null && r.psychro.haOut !== null
              ? [{ x: r.psychro.haOut, y: r.psychro.haIn }] : [])} />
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
              return rh !== null && r.psychro.deltaHa !== null ? [{ x: rh, y: r.psychro.deltaHa }] : [];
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
