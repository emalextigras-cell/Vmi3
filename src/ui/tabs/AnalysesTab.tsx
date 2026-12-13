import { useEffect, useState } from 'react';
import type {
  EnergyEstimate, HourlyProfile, ModeSummary, PeriodAnalysis,
  RapidChange, WeeklyDiagnostic,
} from '../../domain/analysis';
import {
  customPeriod, customPeriodFromDateInputs, dateInputValue, PERIOD_IDS, periodLabel,
  presetPeriod, recordsTimeRange, type PeriodId, type PeriodSelection,
} from '../../domain/period';
import { usableValue, type PreparedRow, type QualityReport } from '../../domain/quality';
import { TimeChart, type ChartPoint } from '../Charts';
import { Card, fmt, HourStrip } from '../common';


/** Point de graphique nettoyé : placeholder/pic exclu = trou marqué, jamais la valeur brute. */
function chartPoint(r: PreparedRow, field: Parameters<typeof usableValue>[1]): ChartPoint {
  const v = usableValue(r, field);
  return { t: r.record.t, v, excluded: v === null && r.record[field] !== null };
}

export function AnalysesTab({
  period, setPeriod, periodRows, periodAnalysis, rapids, hourly, modes, energy, weekly,
  selection, onSelectionChange, availableRange,
}: {
  period: PeriodId; setPeriod: (p: PeriodId) => void;
  periodRows: { rows: PreparedRow[]; quality: QualityReport };
  periodAnalysis: PeriodAnalysis; rapids: RapidChange[]; hourly: HourlyProfile[];
  modes: ModeSummary[]; energy: EnergyEstimate; weekly: WeeklyDiagnostic;
  /**
   * Période complète (preset ou personnalisée), à fournir **avec**
   * `onSelectionChange` : App filtre alors via `selectPeriodRecords`.
   * Sans ces props, repli sur `period`/`setPeriod` et la personnalisée
   * reste un aperçu local non branché sur les analyses.
   */
  selection?: PeriodSelection | undefined;
  onSelectionChange?: ((selection: PeriodSelection) => void) | undefined;
  /** Plage des données éligibles (ms) : bornes min/max des champs date. */
  availableRange?: { from: number; to: number } | null | undefined;
}): React.JSX.Element {
  const [localSelection, setLocalSelection] = useState<PeriodSelection | null>(null);
  const effective = selection ?? localSelection ?? presetPeriod(period);
  const custom = effective.kind === 'custom' ? effective : null;
  const customFrom = custom?.from;
  const customTo = custom?.to;
  const [draftFrom, setDraftFrom] = useState('');
  const [draftTo, setDraftTo] = useState('');
  // Brouillon des champs date resynchronisé quand la sélection change
  // de l'extérieur ; un champ vidé/incomplet reste tel quel (pas d'émission).
  useEffect(() => {
    if (customFrom !== undefined && customTo !== undefined) {
      setDraftFrom(dateInputValue(customFrom));
      setDraftTo(dateInputValue(customTo));
    }
  }, [customFrom, customTo]);

  const emit = (next: PeriodSelection): void => {
    if (!selection) setLocalSelection(next);
    onSelectionChange?.(next);
    // Garde l'ancien état preset en phase (Historique, libellés Données).
    if (next.kind === 'preset') setPeriod(next.id);
  };
  const chooseCustom = (): void => {
    if (custom) return;
    // Départ : plage disponible, sinon ce qui est affiché, sinon aujourd'hui.
    const range = availableRange
      ?? recordsTimeRange(periodRows.rows.map((r) => r.record))
      ?? { from: Date.now(), to: Date.now() };
    emit(customPeriodFromDateInputs(dateInputValue(range.from), dateInputValue(range.to))
      ?? customPeriod(range.from, range.to));
  };
  const onDateChange = (which: 'from' | 'to', value: string): void => {
    const from = which === 'from' ? value : draftFrom;
    const to = which === 'to' ? value : draftTo;
    setDraftFrom(from);
    setDraftTo(to);
    const next = customPeriodFromDateInputs(from, to);
    if (next) emit(next);
  };
  const draftInvalid = custom !== null
    && customPeriodFromDateInputs(draftFrom, draftTo) === null;
  const rangeMin = availableRange
    ? dateInputValue(Math.min(availableRange.from, availableRange.to)) : undefined;
  const rangeMax = availableRange
    ? dateInputValue(Math.max(availableRange.from, availableRange.to)) : undefined;

  return (
    <section role="tabpanel" aria-label="Analyses">
      <fieldset className="actions period-fieldset"><legend className="sr-only">Période</legend>
        {PERIOD_IDS.map((p) => {
          const active = effective.kind === 'preset' && effective.id === p;
          return (
            <button key={p} type="button" className={active ? 'chip active' : 'chip'}
              aria-pressed={active} onClick={() => emit(presetPeriod(p))}>
              {p === 'tout' ? 'Tout' : p}
            </button>
          );
        })}
        <button type="button" className={custom ? 'chip active' : 'chip'}
          aria-pressed={custom !== null} onClick={chooseCustom}>
          Personnalisée
        </button>
      </fieldset>
      {custom && (
        <div className="actions">
          <label htmlFor="period-from">Du{' '}
            <input id="period-from" type="date" value={draftFrom}
              min={rangeMin} max={rangeMax}
              onChange={(e) => onDateChange('from', e.target.value)} />
          </label>
          <label htmlFor="period-to">au{' '}
            <input id="period-to" type="date" value={draftTo}
              min={rangeMin} max={rangeMax}
              onChange={(e) => onDateChange('to', e.target.value)} />
          </label>
        </div>
      )}
      {draftInvalid && (
        <p className="warning" aria-live="polite">
          Choisis une date de début et une date de fin valides : la période
          précédente reste affichée en attendant.
        </p>
      )}
      {custom && !onSelectionChange && (
        <p className="muted small">
          Aperçu local : la période personnalisée n’est pas encore branchée
          sur les analyses, qui restent sur la période prédéfinie.
        </p>
      )}
      <p className="muted small" aria-live="polite">
        Période : {periodLabel(effective)} · {periodRows.rows.length} relevé(s)
        {custom ? ' (jours entiers inclus)' : ''}.
      </p>
      {periodRows.rows.length === 0
        ? <p className="muted">Aucun relevé sur la période : télécharge l’historique ou importe un export VMI+.</p>
        : <>
          <h3>Hygrométrie</h3>
          <p>{periodAnalysis.verdict}</p>
          <div className="grid">
            <Card label="ΔHA médian" value={`${fmt(periodAnalysis.medianDeltaHa, 2)} g/m³`} />
            <Card label="HR salon médiane" value={`${fmt(periodAnalysis.medianSalonRh, 0)} %`} />
            <Card label="Asséchant" value={`${fmt(periodAnalysis.dryingMs / 3_600_000)} h`} />
            <Card label="Humidifiant" value={`${fmt(periodAnalysis.humidifyingMs / 3_600_000)} h`} />
            <Card label="Neutre" value={`${fmt(periodAnalysis.neutralMs / 3_600_000)} h`} />
            <Card label="Lacunes" value={`${fmt(periodAnalysis.gapMs / 3_600_000)} h`} />
            <Card label="Couverture" value={`${periodAnalysis.coverage} (${periodAnalysis.pairs} paires, ${periodAnalysis.days} j)`} />
            <Card label="Changements rapides HA" value={String(rapids.length)} />
          </div>
          <p className="muted small">
            Méthode et limites : interpolation ΔHA bornée à 2 h, trous jamais
            extrapolés ; seuil ±1 g/m³ de l’ordre de l’incertitude des sondes,
            verdict en « potentiel », jamais causal.
          </p>
          <p className="muted small">
            Graphiques : valeurs suspectes (placeholder 20 °C / 50 %, pics isolés)
            exclues comme dans les analyses ; liaison en pointillés quand elles
            séparent deux mesures, rupture seulement sur vrai trou de données.
            {periodRows.rows.some((r) => r.record.reconstructed)
              ? ` ${periodRows.rows.filter((r) => r.record.reconstructed).length} date(s) reconstruite(s) (horloge VMI fausse) placées par le compteur de fonctionnement.`
              : ''}
          </p>
          <TimeChart title="Humidité relative" unit="%" yMin={0} yMax={100} series={[
            { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => chartPoint(r, 'salonHumidity')) },
            { label: 'Entrée d’air supposée', color: '#e8a13a', points: periodRows.rows.map((r) => chartPoint(r, 'incomingHumidity')) },
            { label: 'Sortie résistances supposée', color: '#1da851', points: periodRows.rows.map((r) => chartPoint(r, 'probeHumidity')) },
          ]} />
          <TimeChart title="Humidité absolue calculée" unit="g/m³" series={[
            { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haIn, excluded: r.psychro.haIn === null })) },
            { label: 'Entrant', color: '#e8a13a', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haOut, excluded: r.psychro.haOut === null })) },
          ]} />
          <TimeChart title="Températures" unit="°C" series={[
            { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => chartPoint(r, 'salonTemp')) },
            { label: 'Entrant', color: '#e8a13a', points: periodRows.rows.map((r) => chartPoint(r, 'incomingTemp')) },
            { label: 'Extérieur', color: '#8a6fd6', points: periodRows.rows.map((r) => chartPoint(r, 'outdoorTemp')) },
          ]} />
          <TimeChart title="Débit rapporté" unit="m³/h" series={[
            { label: 'Débit', color: '#0b6fa4', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.airflow })) },
          ]} />
          <TimeChart title="Régime moteur" unit="tr/min" series={[
            { label: 'Tachy', color: '#1da851', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.rpm })) },
          ]} />

          <h3>Profil horaire ΔHA (médianes)</h3>
          <HourStrip label="Profil horaire, humidité salon et écart hygrométrique"
            items={hourly.filter((h) => h.count > 0).map((h) => ({
              key: String(h.hour), top: `${h.hour} h`, icon: 'drop' as const,
              main: h.salonRh === null ? '—' : `${fmt(h.salonRh, 0)} %`,
              sub: `ΔHA ${fmt(h.deltaHa, 1)}`,
            }))} />
          <div className="table-wrap">
            <table>
              <thead><tr><th>Heure</th><th>Relevés</th><th>ΔHA</th><th>HR salon</th></tr></thead>
              <tbody>
                {hourly.filter((h) => h.count > 0).map((h) => (
                  <tr key={h.hour}>
                    <td>{h.hour} h</td><td>{h.count}</td>
                    <td>{fmt(h.deltaHa, 2)}</td><td>{fmt(h.salonRh, 0)} %</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3>Fonctionnement par mode brut</h3>
          <p className="muted small">
            Le mode est un code brut, pas la vitesse manuelle. Comparaison
            observationnelle : météo et occupation non neutralisées.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Mode brut</th><th>Relevés</th><th>Débit méd.</th><th>HR salon</th><th>ΔHA méd.</th><th>Part asséchante</th></tr>
              </thead>
              <tbody>
                {modes.map((m) => (
                  <tr key={m.mode}>
                    <td>{m.mode}</td><td>{m.count}</td>
                    <td>{fmt(m.medianAirflow, 0)} m³/h</td>
                    <td>{fmt(m.medianSalonRh, 0)} %</td>
                    <td>{fmt(m.medianDeltaHa, 2)}</td>
                    <td>{m.dryingShare === null ? '—' : `${Math.round(m.dryingShare * 100)} %`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3>Énergie ventilateur estimée</h3>
          <p>
            {fmt(energy.kwh, 2)} kWh sur {fmt(energy.integratedHours)} h intégrées
            ({energy.excludedIntervals} intervalle(s) exclu(s)).
          </p>
          <p className="muted small">
            Estimation sur points constructeur débit→puissance, pression
            d’installation inconnue, <strong>préchauffage exclu</strong> :
            jamais une consommation totale.
          </p>

          <h3>Diagnostic hebdomadaire</h3>
          <p>{weekly.statement}</p>

          <h3>Qualité des données</h3>
          <p className="muted">
            {periodRows.quality.total} relevés · {periodRows.quality.usablePairs} paires
            exploitables · {periodRows.quality.placeholders} placeholder(s) suspect(s) ·
            {' '}{periodRows.quality.spikes} pic(s) isolé(s) ·
            {' '}{periodRows.quality.implausible} valeur(s) implausible(s) exclue(s) par champ.
          </p>
        </>}
    </section>
  );
}
