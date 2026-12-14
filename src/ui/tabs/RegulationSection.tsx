import { useMemo, useState } from 'react';
import type { PreparedRow } from '../../domain/quality';
import {
  dailyProgramme, evaluateTrial, loadThresholds, loadTrial, saveThresholds,
  saveTrial, startTrial, WEATHER_PLACE,
  type AnalysisFloor, type Forecast, type ModeTrial,
  type RegulationSummary, type TrialThresholds,
} from '../../domain/regulation';
import { fmt } from '../common';

const dayTime = (t: number): string => new Date(t).toLocaleString('fr-FR', {
  weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const hourOnly = (t: number): string =>
  `${new Date(t).getHours()} h${new Date(t).getMinutes() ? ` ${String(new Date(t).getMinutes()).padStart(2, '0')}` : ''}`;

/**
 * Surveillance de l'algorithme VMI + programme journalier d'essais de
 * mode 1/2/3. Conseil seulement : rien n'est écrit sur la VMI, Alexis
 * change les modes à la main. Garde-fous et seuils heuristiques
 * étiquetés et réglables.
 */
export function RegulationSection({
  regulation, recentRows, analysisFloor, floorExcluded, onAnalysisFloorChange,
  forecast, forecastTried,
}: {
  regulation: RegulationSummary | null;
  recentRows: PreparedRow[];
  analysisFloor: AnalysisFloor;
  floorExcluded: number;
  onAnalysisFloorChange: (floor: AnalysisFloor) => void;
  forecast: Forecast | null;
  forecastTried: boolean;
}): React.JSX.Element {
  const [thresholds, setThresholds] = useState<TrialThresholds>(() => loadThresholds());
  const [trial, setTrial] = useState<ModeTrial | null>(() => loadTrial());
  const programme = useMemo(
    () => dailyProgramme(recentRows, forecast, thresholds),
    [recentRows, forecast, thresholds]);
  const evaluation = useMemo(
    () => (trial ? evaluateTrial(recentRows, trial, thresholds) : null),
    [recentRows, trial, thresholds]);

  const updateThreshold = (key: keyof TrialThresholds, value: string): void => {
    const parsed = Number(value.replace(',', '.'));
    if (!Number.isFinite(parsed)) return;
    const next = { ...thresholds, [key]: parsed };
    setThresholds(next);
    saveThresholds(next);
  };

  return (
    <>
      <h3>Relevés mal datés exclus des analyses</h3>
      <div className="actions">
        <label>
          <input type="checkbox" checked={analysisFloor.enabled}
            onChange={(e) => onAnalysisFloorChange(
              { ...analysisFloor, enabled: e.target.checked })} />{' '}
          Ne pas analyser avant le
        </label>
        <input type="date" value={analysisFloor.date} aria-label="Date plancher d’analyse"
          onChange={(e) => {
            if (e.target.value) {
              onAnalysisFloorChange({ ...analysisFloor, date: e.target.value });
            }
          }} />
      </div>
      <p className="muted small">
        {analysisFloor.enabled
          ? `${floorExcluded} relevé(s) antérieur(s) au ${new Date(`${analysisFloor.date}T00:00:00`).toLocaleDateString('fr-FR')} exclu(s) des analyses : journées mal datées par l’horloge de l’époque. Données conservées en local et dans les archives, jamais détruites ; décoche pour tout réinclure.`
          : 'Exclusion désactivée : tous les relevés, y compris mal datés, entrent dans les analyses.'}
      </p>

      <h3>Régulation : surveillance de l’algorithme VMI</h3>
      {regulation && regulation.readings > 0 ? (
        <>
          <p>
            Le mode est un régime de régulation : la VMI choisit elle-même
            un palier de vitesse interne. Sur la période,{' '}
            {regulation.transitions} transition(s) de vitesse ou de débit
            dans le même mode
            {regulation.transitions > 0
              ? `, dont ${regulation.event1Transitions} marquée(s) Event 1 (association constatée, signification non documentée)` : ''}.
          </p>
          {regulation.modes.map((mode) => (
            <div key={mode.mode}>
              <p>
                <strong>Mode {mode.mode}</strong> : {mode.count} relevé(s),{' '}
                {fmt(mode.share * 100, 0)} % du temps, débit moyen pondéré{' '}
                {fmt(mode.weightedAirflow, 0)} m³/h.
              </p>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Palier vitesse</th><th>Part</th><th>Débit médian</th><th>Relevés</th></tr></thead>
                  <tbody>
                    {mode.tiers.map((tier) => (
                      <tr key={tier.speed}>
                        <td>{tier.speed}</td>
                        <td>{fmt(tier.share * 100, 1)} %</td>
                        <td>{fmt(tier.medianAirflow, 0)} m³/h</td>
                        <td>{tier.count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
          <p className="muted small">
            Conditions typiques des montées ({regulation.up.count}) : HR salon
            médiane {fmt(regulation.up.salonRh, 0)} %, salon{' '}
            {fmt(regulation.up.salonTemp, 1)} °C, entrant{' '}
            {fmt(regulation.up.incomingTemp, 1)} °C, ΔHA{' '}
            {fmt(regulation.up.deltaHa, 1)} g/m³. Descentes
            ({regulation.down.count}) : HR {fmt(regulation.down.salonRh, 0)} %,
            salon {fmt(regulation.down.salonTemp, 1)} °C, entrant{' '}
            {fmt(regulation.down.incomingTemp, 1)} °C, ΔHA{' '}
            {fmt(regulation.down.deltaHa, 1)} g/m³. Descriptif : la logique
            interne de l’algorithme n’est pas documentée, on observe ses
            choix ; météo et occupation non neutralisées. La régulation fine
            du moteur (régime/PWM à débit constant) se lit dans Santé moteur.
          </p>
        </>
      ) : (
        <p className="muted">Pas de relevé avec mode sur la période.</p>
      )}

      <h3>Programme journalier proposé (essais de mode)</h3>
      <p className="muted small">
        {programme.source === 'meteo'
          ? `Basé sur les prévisions Open-Meteo pour ${WEATHER_PLACE.label}, récupérées à l’ouverture (seules les coordonnées de la commune sortent du téléphone) et l’humidité récente du salon.`
          : forecastTried
            ? 'Sans réseau ou prévisions indisponibles : programme basé sur l’historique seul (profil par heure), dit explicitement. Il ne connaît pas la météo à venir.'
            : 'Prévisions météo en cours de récupération ; en attendant, programme basé sur l’historique seul.'}
        {' '}Conseil seulement, jamais automatique : tu changes les modes à
        la main, l’application ne touche pas à la VMI. Seuils heuristiques
        réglables ci-dessous.
      </p>
      {programme.blockers.length > 0 && (
        <p className="warning" aria-live="polite">
          Garde-fou actif : aucune montée de mode proposée ({programme.blockers.join(' ; ')}).
        </p>
      )}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Quand</th><th>Mode conseillé</th><th>Pourquoi</th></tr></thead>
          <tbody>
            {programme.windows.map((window) => (
              <tr key={window.start}>
                <td>{dayTime(window.start)} → {hourOnly(window.end)}</td>
                <td><strong>Mode {window.mode}</strong></td>
                <td>{window.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className="fold">
        <summary>Seuils de garde-fou (heuristiques réglables)</summary>
        <div className="actions">
          <label>Extérieur minimum (°C){' '}
            <input type="number" inputMode="decimal" value={thresholds.minOutdoorTempC}
              onChange={(e) => updateThreshold('minOutdoorTempC', e.target.value)} />
          </label>
          <label>Salon minimum (°C){' '}
            <input type="number" inputMode="decimal" value={thresholds.minSalonTempC}
              onChange={(e) => updateThreshold('minSalonTempC', e.target.value)} />
          </label>
          <label>HR salon maximum (%){' '}
            <input type="number" inputMode="decimal" value={thresholds.maxSalonRhPct}
              onChange={(e) => updateThreshold('maxSalonRhPct', e.target.value)} />
          </label>
          <label>Air entrant saturé dès (% HR){' '}
            <input type="number" inputMode="decimal" value={thresholds.maxIncomingRhPct}
              onChange={(e) => updateThreshold('maxIncomingRhPct', e.target.value)} />
          </label>
          <label>Mode 3 si ΔHA au-delà de (g/m³){' '}
            <input type="number" inputMode="decimal" value={thresholds.mode3DeltaHa}
              onChange={(e) => updateThreshold('mode3DeltaHa', e.target.value)} />
          </label>
        </div>
        <p className="muted small">
          Par défaut : rien sous 5 °C extérieur, salon sous 18 °C ou HR
          salon au-dessus de 65 % ; air entrant saturé à écart faible =
          mode 1. Un essai de montée se borne à 4 h, puis retour au mode
          habituel et comparaison avant/après.
        </p>
      </details>

      <h3>Suivi d’essai avant / après</h3>
      {trial && evaluation ? (
        <>
          <p>
            Essai mode {trial.mode} marqué le {dayTime(trial.startedAt)},
            fin prévue {dayTime(trial.plannedEnd)}
            {evaluation.finished ? ' (terminé : pense à revenir au mode habituel si ce n’est pas fait)' : ''}.
            Avant : HR salon {fmt(trial.baseline.salonRh, 0)} %, salon{' '}
            {fmt(trial.baseline.salonTemp, 1)} °C, ΔHA{' '}
            {fmt(trial.baseline.deltaHa, 1)} g/m³. Pendant/après
            ({evaluation.during.readings} relevé(s)) : HR{' '}
            {fmt(evaluation.during.salonRh, 0)} %, salon{' '}
            {fmt(evaluation.during.salonTemp, 1)} °C, ΔHA{' '}
            {fmt(evaluation.during.deltaHa, 1)} g/m³. Comparaison
            descriptive : météo et occupation non neutralisées.
          </p>
          {evaluation.stopAlert && (
            <p className="warning" aria-live="polite">Arrêt conseillé : {evaluation.stopAlert}</p>
          )}
          <div className="actions">
            <button type="button" onClick={() => { setTrial(null); saveTrial(null); }}>
              Clore le suivi d’essai
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="muted small">
            Quand tu lances un essai du programme, marque-le ici : la
            référence d’avant (6 h) est gardée, puis comparée aux relevés
            pendant et après. Le marquage ne change aucun réglage.
          </p>
          <div className="actions">
            {[1, 2, 3].map((mode) => (
              <button key={mode} type="button" onClick={() => {
                const next = startTrial(recentRows, mode as 1 | 2 | 3, 4);
                setTrial(next);
                saveTrial(next);
              }}>
                Marquer un essai mode {mode} (4 h)
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}
