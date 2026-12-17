/**
 * Onglet Graphiques plein écran (demande Alexis 15/12/2026 : il aime
 * les graphiques, Analyses devenait long). Même période partagée,
 * curseur heure précise de TimeChart, valeurs suspectes exclues
 * comme dans les analyses.
 */
import type { PeriodId, PeriodSelection } from '../../domain/period';
import { usableValue, type PreparedRow, type QualityReport } from '../../domain/quality';
import { TimeChart, type ChartPoint } from '../Charts';
import { PeriodSelector } from '../PeriodSelector';

function chartPoint(r: PreparedRow, field: Parameters<typeof usableValue>[1]): ChartPoint {
  const v = usableValue(r, field);
  return { t: r.record.t, v, excluded: v === null && r.record[field] !== null };
}

export function GraphiquesTab({
  period, setPeriod, selection, onSelectionChange, availableRange, periodRows,
}: {
  period: PeriodId; setPeriod: (p: PeriodId) => void;
  selection: PeriodSelection;
  onSelectionChange: (selection: PeriodSelection) => void;
  availableRange?: { from: number; to: number } | null | undefined;
  periodRows: { rows: PreparedRow[]; quality: QualityReport };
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
