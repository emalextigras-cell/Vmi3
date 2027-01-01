import type {
  DryingHours, EnergyEstimate, HourlyProfile, PeriodAnalysis,
  RapidChange, WeeklyDiagnostic,
} from '../../domain/analysis';
import {
  periodLabel, presetPeriod, type PeriodId, type PeriodSelection,
} from '../../domain/period';
import type { PreparedRow, QualityReport } from '../../domain/quality';
import { PeriodSelector } from '../PeriodSelector';
import { motorPlainConclusion } from '../../domain/conclusions';
import { Card, fmt } from '../common';
import type { MotorTrend } from '../../domain/surveillance';
import type {
  AnalysisFloor, DailyProgramme, Forecast, RegulationSummary, TrialThresholds,
} from '../../domain/regulation';
import { AnalysisFloorSection, RegulationSection } from './RegulationSection';
import type { ConditionsSnapshot } from '../../domain/conditions';


export function AnalysesTab({
  period, setPeriod, periodRows, periodAnalysis, rapids, hourly, energy, weekly,
  selection, onSelectionChange, availableRange, drying, motor,
  regulation, recentRows, analysisFloor, floorExcluded,
  onAnalysisFloorChange,
  forecast, forecastTried, conditions, connected, liveConditionsAt,
  liveSalonAt, liveIncomingAt,
  thresholds, onThresholdsChange, dataLoading,
  onProgrammeJournal, journalOk, journalLines,
}: {
  period: PeriodId; setPeriod: (p: PeriodId) => void;
  periodRows: { rows: PreparedRow[]; quality: QualityReport };
  periodAnalysis: PeriodAnalysis; rapids: RapidChange[]; hourly: HourlyProfile[];
  energy: EnergyEstimate; weekly: WeeklyDiagnostic;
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
  onAnalysisFloorChange?: ((floor: AnalysisFloor) => boolean) | undefined;
  forecast?: Forecast | null | undefined;
  forecastTried?: boolean | undefined;
  conditions?: ConditionsSnapshot | null | undefined;
  connected?: boolean | undefined;
  liveConditionsAt?: number | undefined;
  liveSalonAt?: number | undefined;
  liveIncomingAt?: number | undefined;
  thresholds: TrialThresholds;
  onProgrammeJournal?: ((programme: DailyProgramme, seasonCode: number | null) => void) | undefined;
  journalOk?: boolean | null | undefined;
  journalLines?: number | undefined;
  /** Applique les seuils canoniques ; false = persistance locale échouée. */
  onThresholdsChange: (thresholds: TrialThresholds) => boolean;
  dataLoading?: boolean | undefined;
}): React.JSX.Element {
  const effective = selection ?? presetPeriod(period);
  return (
    <section aria-label="Analyses">
      <PeriodSelector period={period} setPeriod={setPeriod}
        selection={effective}
        onSelectionChange={onSelectionChange ?? (() => undefined)}
        availableRange={availableRange} rowsCount={periodRows.rows.length} />
      {analysisFloor && onAnalysisFloorChange && (
        <RegulationSection regulation={regulation ?? null}
          recentRows={recentRows ?? periodRows.rows}
          forecast={forecast ?? null} forecastTried={forecastTried ?? false}
          conditions={conditions ?? null}
          connected={connected ?? false}
          liveConditionsAt={liveConditionsAt}
          liveSalonAt={liveSalonAt} liveIncomingAt={liveIncomingAt}
          thresholds={thresholds}
          onThresholdsChange={onThresholdsChange}
          onProgrammeJournal={onProgrammeJournal} journalOk={journalOk}
          journalLines={journalLines} />
      )}

          {analysisFloor && onAnalysisFloorChange && (
            <AnalysisFloorSection analysisFloor={analysisFloor}
              floorExcluded={floorExcluded ?? 0}
              onAnalysisFloorChange={onAnalysisFloorChange} />
          )}
      {periodRows.rows.length === 0
        ? <p className="muted">{dataLoading
          ? 'Chargement des données locales…'
          : 'Aucun relevé sur la période : télécharge l’historique ou importe un export VMI+.'}</p>
        : <>
          <h3>Passé — hygrométrie observée (période choisie, {periodRows.rows.length} relevé(s))</h3>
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
              en « potentiel », jamais causal. Graphiques (onglet Graphiques) : valeurs suspectes
              (placeholder 20 °C / 50 %, pics isolés) exclues comme dans les
              analyses ; liaison en pointillés quand elles séparent deux
              mesures, rupture seulement sur vrai trou de données. Touche
              une légende de graphique pour masquer ou réafficher une série.
              {periodRows.rows.some((r) => r.record.reconstructed)
                ? ` ${periodRows.rows.filter((r) => r.record.reconstructed).length} date(s) reconstruite(s) (horloge VMI fausse) : jour replacé par le compteur de fonctionnement, heure approximative — le décalage d’horloge, inconnu, peut dépasser une heure ; les analyses horaires sont à lire à ce décalage près.`
                : ''}
            </p>
          </details>
          <h3>Santé moteur (période choisie, {periodRows.rows.length} relevé(s))</h3>
          {motor ? (
            <>
              <p><strong>{motorPlainConclusion(motor)}</strong></p>
              <p>
                Chiffres : à débit constant {fmt(motor.airflow, 0)} m³/h ({motor.count} relevés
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
                Le programme filtre de la VMI est un décompte de jours
                programmable, pas une mesure d'encrassement : ce suivi
                moteur est le témoin réel. Descriptif : vent, température
                et état des bouches non neutralisés.
              </p>
            </>
          ) : (
            <p className="muted">Pas assez de relevés au débit habituel sur la période (minimum 20) pour une tendance moteur.</p>
          )}

          <h3>Heures favorables à l’assèchement — observées sur la période (passé)</h3>
          <p className="muted small">Passé moyen par heure, à ne pas confondre avec le programme prévu pour les prochaines 24 h ci-dessus, qui peut différer selon la météo du jour.</p>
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

          <h3>Énergie ventilateur estimée (période choisie)</h3>
          <p>
            {fmt(energy.kwh, 2)} kWh sur {fmt(energy.integratedHours)} h intégrées
            ({energy.excludedIntervals} intervalle(s) exclu(s)).
          </p>
          <p className="muted small">
            Estimation sur points constructeur débit→puissance, pression
            d’installation inconnue, <strong>préchauffage exclu</strong> :
            jamais une consommation totale.
          </p>

          <h3>Diagnostic hebdomadaire (deux fenêtres de sept jours ancrées au dernier relevé, après plancher, pas la période choisie{weekly.previousWindow && weekly.currentWindow
            ? ` : ${weekly.previousWindow.fromDay} → ${weekly.previousWindow.toDay} contre ${weekly.currentWindow.fromDay} → ${weekly.currentWindow.toDay}`
            : ''})</h3>
          <p>{weekly.statement}</p>

          <h3>Qualité des données (période choisie)</h3>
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
