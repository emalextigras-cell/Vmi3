import { useMemo, useState } from 'react';
import type { PreparedRow } from '../../domain/quality';
import {
  dailyProgramme, loadThresholds, nominalAirflow, saveThresholds,
  summarizeBySeasonMode, WEATHER_PLACE,
  type AnalysisFloor, type Forecast, type RegulationSummary,
  type TrialThresholds,
} from '../../domain/regulation';
import { fmt } from '../common';
import { modeLabel, seasonLabel, SOURCE_NOTE } from '../../domain/labels';

const dayTime = (t: number): string => new Date(t).toLocaleString('fr-FR', {
  weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const hourOnly = (t: number): string =>
  `${new Date(t).getHours()} h${new Date(t).getMinutes() ? ` ${String(new Date(t).getMinutes()).padStart(2, '0')}` : ''}`;

/**
 * Analyses, partie modes, en 3 blocs simples (demande Alexis
 * 14/12/2026) : 1. programme proposé en fenêtres d'essai réelles,
 * 2. régulation observée (repliée), 3. comparaison par saison puis
 * par mode. Conseil seulement : rien n'est écrit sur la VMI, Alexis
 * change les modes à la main. Garde-fous heuristiques réglables.
 */
export function RegulationSection({
  regulation, recentRows, analysisFloor, floorExcluded, factorySeasonExcluded,
  onAnalysisFloorChange, forecast, forecastTried,
}: {
  regulation: RegulationSummary | null;
  recentRows: PreparedRow[];
  analysisFloor: AnalysisFloor;
  floorExcluded: number;
  factorySeasonExcluded?: number | undefined;
  onAnalysisFloorChange: (floor: AnalysisFloor) => void;
  forecast: Forecast | null;
  forecastTried: boolean;
}): React.JSX.Element {
  const [thresholds, setThresholds] = useState<TrialThresholds>(() => loadThresholds());
  const programme = useMemo(
    () => dailyProgramme(recentRows, forecast, thresholds),
    [recentRows, forecast, thresholds]);
  const seasonComparison = useMemo(
    () => summarizeBySeasonMode(recentRows), [recentRows]);
  const mode1Airflow = nominalAirflow(1);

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
      <div className="actions">
        <label>
          <input type="checkbox" checked={analysisFloor.excludeFactorySeason}
            onChange={(e) => onAnalysisFloorChange(
              { ...analysisFloor, excludeFactorySeason: e.target.checked })} />{' '}
          Exclure les relevés Saison 0 (essais d’usine observés)
        </label>
      </div>
      <p className="muted small">
        {analysisFloor.excludeFactorySeason
          ? `${factorySeasonExcluded ?? seasonComparison.factorySeasonCount} relevé(s) Saison 0 exclu(s) des analyses et de la comparaison : chez toi, uniquement des essais d’usine avant installation, reconstruits sur de vraies journées. Données conservées, décoche pour réinclure.`
          : 'Exclusion Saison 0 désactivée : les relevés d’essais d’usine entrent dans les analyses.'}
      </p>

      <h3>1. Programme proposé (prochaines 24 h)</h3>
      <p className="muted small">
        {programme.source === 'meteo'
          ? `Basé sur les prévisions Open-Meteo pour ${WEATHER_PLACE.label}, récupérées à l’ouverture (seules les coordonnées de la commune sortent du téléphone) et l’humidité récente du salon.`
          : forecastTried
            ? 'Sans réseau ou prévisions indisponibles : programme basé sur l’historique seul (profil par heure), dit explicitement. Il ne connaît pas la météo à venir.'
            : 'Prévisions météo en cours de récupération ; en attendant, programme basé sur l’historique seul.'}
        {' '}Fenêtres d’essai réelles, montée bornée à 4 h. Conseil
        seulement, jamais automatique : tu changes les modes à la main,
        l’application ne touche pas à la VMI. Débit nominal théorique
        rapporté par la VMI au palier habituel, pas mesuré dans les gaines.
      </p>
      {programme.blockers.length > 0 && (
        <p className="warning" aria-live="polite">
          Garde-fou actif : aucune montée de mode proposée ({programme.blockers.join(' ; ')}).
        </p>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Quand</th><th>Mode conseillé</th><th>Débit nominal prévu</th><th>Pourquoi</th></tr>
          </thead>
          <tbody>
            {programme.windows.map((window) => (
              <tr key={window.start}>
                <td>{dayTime(window.start)} → {hourOnly(window.end)}</td>
                <td><strong>{modeLabel(window.mode)}</strong></td>
                <td>
                  {window.nominalAirflow === null
                    ? 'inconnu (mode jamais observé)'
                    : `${fmt(window.nominalAirflow, 0)} m³/h`
                      + (window.renewalPerHour !== null
                        ? ` (${fmt(window.renewalPerHour, 2)} vol/h)` : '')
                      + (window.mode !== 1 && mode1Airflow
                        ? `, +${fmt((window.nominalAirflow / mode1Airflow - 1) * 100, 0)} % vs mode 1`
                        : '')}
                </td>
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
          mode 1. Un essai de montée est borné à 4 h dans le programme
          même, puis retour au mode habituel.
        </p>
      </details>

      <details className="fold">
        <summary><strong>2. Régulation observée</strong> (surveillance de l’algorithme VMI, période choisie)</summary>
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
                  <strong>{modeLabel(mode.mode)}</strong> : {mode.count} relevé(s),{' '}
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
      </details>

      <h3>3. Comparaison par saison, puis par mode</h3>
      <p className="muted small">
        La VMI fournit le code Saison dans chaque relevé : comparer les
        modes sans la saison reviendrait à comparer octobre à décembre.
        Historique analysé depuis le plancher ci-dessus, conditions
        affichées à côté de chaque mode. {SOURCE_NOTE}
        {seasonComparison.unknownSeasonCount > 0
          ? ` ${seasonComparison.unknownSeasonCount} relevé(s) sans code Saison exclu(s) de cette comparaison.`
          : ''}
        {seasonComparison.factorySeasonCount > 0
          ? ` ${seasonComparison.factorySeasonCount} relevé(s) Saison 0 (essais d’usine) exclu(s) de cette comparaison.`
          : ''}
      </p>
      {seasonComparison.seasons.length === 0 ? (
        <p className="muted">Aucun relevé avec code Saison dans l’historique analysé.</p>
      ) : seasonComparison.seasons.map((season) => (
        <div key={season.season}>
          <p>
            <strong>{seasonLabel(season.season)}</strong>
            {season.absentModes.length > 0
              ? ` — mode(s) ${season.absentModes.join(', ')} absent(s) de cette saison`
              : ''}
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Mode</th><th>Relevés</th><th>Débit méd.</th>
                  <th>T entrant méd.</th><th>HR salon</th><th>ΔHA méd.</th>
                  <th>Part asséchante</th>
                </tr>
              </thead>
              <tbody>
                {season.modes.map((m) => (
                  <tr key={m.mode}>
                    <td>{modeLabel(m.mode)}</td><td>{m.count}</td>
                    <td>{fmt(m.medianAirflow, 0)} m³/h</td>
                    <td>{fmt(m.medianIncomingTemp, 1)} °C</td>
                    <td>{fmt(m.medianSalonRh, 0)} %</td>
                    <td>{fmt(m.medianDeltaHa, 2)}</td>
                    <td>{m.dryingShare === null ? '—' : `${Math.round(m.dryingShare * 100)} %`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className={season.comparable ? 'muted small' : 'warning'}>
            {season.comparabilityNote}
          </p>
        </div>
      ))}
    </>
  );
}
