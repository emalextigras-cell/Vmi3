import { useEffect, useState } from 'react';
import type {
  DryingHours, EnergyEstimate, HourlyProfile, ModeSummary, PeriodAnalysis,
  RapidChange, WeeklyDiagnostic,
} from '../../domain/analysis';
import {
  customPeriod, customPeriodFromDateInputs, dateInputValue, PERIOD_IDS, periodLabel,
  presetPeriod, recordsTimeRange, type PeriodId, type PeriodSelection,
} from '../../domain/period';
import { usableValue, type PreparedRow, type QualityReport } from '../../domain/quality';
import { TimeChart, type ChartPoint } from '../Charts';
import { Card, fmt } from '../common';
import type { MotorTrend } from '../../domain/surveillance';
import type {
  AnalysisFloor, Forecast, RegulationSummary,
} from '../../domain/regulation';
import { RegulationSection } from './RegulationSection';


/** Point de graphique nettoyé : placeholder/pic exclu = trou marqué, jamais la valeur brute. */
function chartPoint(r: PreparedRow, field: Parameters<typeof usableValue>[1]): ChartPoint {
  const v = usableValue(r, field);
  return { t: r.record.t, v, excluded: v === null && r.record[field] !== null };
}

export function AnalysesTab({
  period, setPeriod, periodRows, periodAnalysis, rapids, hourly, modes, energy, weekly,
  selection, onSelectionChange, availableRange, drying, motor,
  regulation, recentRows, analysisFloor, floorExcluded, onAnalysisFloorChange,
  forecast, forecastTried,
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
  /** Heures favorables à l'assèchement (domaine) ; repli sans résumé. */
  drying?: DryingHours | undefined;
  motor?: MotorTrend | null | undefined;
  regulation?: RegulationSummary | null | undefined;
  recentRows?: PreparedRow[] | undefined;
  analysisFloor?: AnalysisFloor | undefined;
  floorExcluded?: number | undefined;
  onAnalysisFloorChange?: ((floor: AnalysisFloor) => void) | undefined;
  forecast?: Forecast | null | undefined;
  forecastTried?: boolean | undefined;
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
          <details className="fold">
            <summary>Méthode et limites</summary>
            <p className="muted small">
              Interpolation ΔHA bornée à 2 h, trous jamais extrapolés ;
              seuil ±1 g/m³ de l’ordre de l’incertitude des sondes, verdict
              en « potentiel », jamais causal. Graphiques : valeurs suspectes
              (placeholder 20 °C / 50 %, pics isolés) exclues comme dans les
              analyses ; liaison en pointillés quand elles séparent deux
              mesures, rupture seulement sur vrai trou de données. Touche
              une légende de graphique pour masquer ou réafficher une série.
              {periodRows.rows.some((r) => r.record.reconstructed)
                ? ` ${periodRows.rows.filter((r) => r.record.reconstructed).length} date(s) reconstruite(s) (horloge VMI fausse) : jour replacé par le compteur de fonctionnement, heure approximative — le décalage d’horloge, inconnu, peut dépasser une heure ; les analyses horaires sont à lire à ce décalage près.`
                : ''}
            </p>
          </details>
          <TimeChart title="Humidité relative" unit="%" yMin={0} yMax={100} series={[
            { label: 'Salon', color: 'var(--series-1)', points: periodRows.rows.map((r) => chartPoint(r, 'salonHumidity')) },
            { label: 'Entrée d’air supposée', color: 'var(--series-2)', points: periodRows.rows.map((r) => chartPoint(r, 'incomingHumidity')) },
            { label: 'Sortie résistances supposée', color: 'var(--series-3)', points: periodRows.rows.map((r) => chartPoint(r, 'probeHumidity')) },
          ]} />
          <TimeChart title="Humidité absolue calculée" unit="g/m³" series={[
            { label: 'Salon', color: 'var(--series-1)', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haIn, excluded: r.psychro.haIn === null })) },
            { label: 'Entrant', color: 'var(--series-2)', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haOut, excluded: r.psychro.haOut === null })) },
          ]} />
          <TimeChart title="Températures" unit="°C" series={[
            { label: 'Salon', color: 'var(--series-1)', points: periodRows.rows.map((r) => chartPoint(r, 'salonTemp')) },
            { label: 'Entrant', color: 'var(--series-2)', points: periodRows.rows.map((r) => chartPoint(r, 'incomingTemp')) },
            { label: 'Extérieur', color: 'var(--series-4)', points: periodRows.rows.map((r) => chartPoint(r, 'outdoorTemp')) },
          ]} />
          <TimeChart title="Débit rapporté" unit="m³/h" series={[
            { label: 'Débit', color: 'var(--series-1)', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.airflow })) },
          ]} />
          <TimeChart title="Régime moteur" unit="tr/min" series={[
            { label: 'Tachy', color: 'var(--series-3)', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.rpm })) },
          ]} />

          <h3>Santé moteur (PWM, régime, pression)</h3>
          {motor ? (
            <>
              <p>
                À débit constant {fmt(motor.airflow, 0)} m³/h ({motor.count} relevés
                sur {fmt(motor.days, 0)} j, placeholders exclus), médianes
                première → seconde moitié de la période : PWM{' '}
                {fmt(motor.pwmFirst, 0)} → {fmt(motor.pwmLast, 0)}/1000
                ({motor.pwmDriftPct === null ? '—' : `${motor.pwmDriftPct >= 0 ? '+' : ''}${fmt(motor.pwmDriftPct, 1)} %`}),
                régime {fmt(motor.rpmFirst, 0)} → {fmt(motor.rpmLast, 0)} tr/min
                ({motor.rpmDriftPct === null ? '—' : `${motor.rpmDriftPct >= 0 ? '+' : ''}${fmt(motor.rpmDriftPct, 1)} %`}),
                pression {fmt(motor.pressureFirst, 1)} → {fmt(motor.pressureLast, 1)}
                ({motor.pressureDriftPct === null ? '—' : `${motor.pressureDriftPct >= 0 ? '+' : ''}${fmt(motor.pressureDriftPct, 1)} %`}).
              </p>
              <p className="muted small">
                À débit égal, un PWM ou un régime qui monte dans le temps
                signale une résistance qui augmente (filtre en tête) ; une
                baisse après changement de filtre est le signe attendu.
                L'indice d'encrassement rapporté par la VMI peut rester figé :
                ce suivi est le témoin réel. Descriptif : vent, température
                et état des bouches non neutralisés.
              </p>
            </>
          ) : (
            <p className="muted">Pas assez de relevés au débit habituel sur la période (minimum 20) pour une tendance moteur.</p>
          )}

          <h3>Heures favorables à l’assèchement</h3>
          {drying?.best && drying.worst ? (
            <>
              <p>
                Assèchement le plus favorable entre{' '}
                <strong>{drying.best.startHour} h et {drying.best.endHour} h</strong> :
                écart moyen ΔHA {fmt(drying.best.meanDeltaHa, 1)} g/m³.
                Le moins favorable entre{' '}
                <strong>{drying.worst.startHour} h et {drying.worst.endHour} h</strong> :
                ΔHA {fmt(drying.worst.meanDeltaHa, 1)} g/m³
                {drying.worst.meanDeltaHa <= 1
                  ? ' — ventiler fort à ces heures sèche peu, voire humidifie.'
                  : '.'}
              </p>
              <ul className="strip drying-strip"
                aria-label="Écart hygrométrique médian par heure">
                {drying.hours.filter((h) => h.count > 0).map((h) => (
                  <li key={h.hour}
                    className={`strip-item drying-${h.level}`}>
                    <div className="strip-hour">{h.hour} h</div>
                    <div className="strip-main">
                      {h.deltaHa === null ? '—' : fmt(h.deltaHa, 1)}
                    </div>
                    <div className="strip-sub">ΔHA g/m³</div>
                    <div className="drying-level">
                      {h.level === 'favorable' ? 'Favorable'
                        : h.level === 'humidifying' ? 'Humidifiant'
                          : h.level === 'neutral' ? 'Neutre' : 'Peu de données'}
                    </div>
                  </li>
                ))}
              </ul>
              <p className="muted small">
                Période : {periodLabel(effective)} · {drying.usableReadings}{' '}
                relevé(s) valide(s) sur {drying.days} jour(s), placeholders et
                pics exclus. Médiane ΔHA par heure, fenêtres de 4 h comparées ;
                seuil ±1 g/m³ de l’ordre de l’incertitude des sondes.
                Descriptif : météo et occupation non neutralisées, le rythme
                peut changer selon la saison.
                {periodRows.rows.some((r) => r.record.reconstructed)
                  && ' Une partie des relevés a une heure reconstruite approximative : les fenêtres horaires peuvent être décalées d’autant.'}
              </p>
            </>
          ) : (
            <p className="muted">
              Pas assez de relevés valides par heure sur la période pour
              dégager des heures favorables (minimum 3 relevés exploitables
              par heure, sur des fenêtres de 4 h complètes).
            </p>
          )}
          <details className="fold">
            <summary>Tableau horaire détaillé</summary>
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
          </details>

          {analysisFloor && onAnalysisFloorChange && (
            <RegulationSection regulation={regulation ?? null}
              recentRows={recentRows ?? periodRows.rows}
              analysisFloor={analysisFloor} floorExcluded={floorExcluded ?? 0}
              onAnalysisFloorChange={onAnalysisFloorChange}
              forecast={forecast ?? null} forecastTried={forecastTried ?? false} />
          )}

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
