/**
 * Onglet Graphiques plein écran (demande Alexis 15/12/2026 : il aime
 * les graphiques, Analyses devenait long). Même période partagée,
 * curseur heure précise de TimeChart, valeurs suspectes exclues
 * comme dans les analyses.
 */
import type { PeriodId, PeriodSelection } from '../../domain/period';
import type { AnalysisFloor } from '../../domain/regulation';
import { usableValue, type PreparedRow, type QualityReport } from '../../domain/quality';
import { ScatterChart, TimeChart, type ChartPoint } from '../Charts';
import { PeriodSelector } from '../PeriodSelector';

function chartPoint(r: PreparedRow, field: Parameters<typeof usableValue>[1]): ChartPoint {
  const v = usableValue(r, field);
  return { t: r.record.t, v, excluded: v === null && r.record[field] !== null };
}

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
            vLine={19.5} hLine={1} note="Chaque point est un relevé, compté un par un, pas pondéré par la durée. Points verts : humidité salon au moins 50 %. Traits pointillés : salon 19,5 °C et ΔHA +1 g/m³. Le bassin favorable est en haut à droite, points verts, avec seuil ΔHA croissant avec l’écart de température."
            points={rows.flatMap((r) => {
              const temp = usableValue(r, 'salonTemp');
              const rh = usableValue(r, 'salonHumidity'); return temp !== null && r.psychro.deltaHa !== null ? [{ x: temp, y: r.psychro.deltaHa, highlight: rh !== null && rh >= 50 }] : [];
            })} />
          <ScatterChart title="Corrélation : humidité absolue salon contre entrant" diagonal
            xLabel="HA air entrant (g/m³)" yLabel="HA salon (g/m³)"
            note="Chaque point est un relevé, compté un par un, pas pondéré par la durée. Au-dessus de la diagonale, le salon contient plus d’eau que l’air entrant : ventiler assèche en absolu. En dessous, ventiler humidifie en absolu. Droites pointillées parallèles : ΔHA +1 et −1 g/m³, franchement sec au-dessus, franchement humide en dessous."
            points={rows.flatMap((r) => r.psychro.haIn !== null && r.psychro.haOut !== null
              ? [{ x: r.psychro.haOut, y: r.psychro.haIn }] : [])} />
          <ScatterChart title="Corrélation : écart d’humidité absolue selon l’humidité salon"
            xLabel="Humidité salon (% HR)" yLabel="ΔHA salon − entrant (g/m³)"
            vLine={50} hLine={1} note="Chaque point est un relevé, compté un par un, pas pondéré par la durée. Traits pointillés : humidité salon 50 % entrée et ΔHA +1 g/m³. Sortie à 45 %. Le bassin favorable est en haut à droite, avec en plus salon au moins 19,5 °C."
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
