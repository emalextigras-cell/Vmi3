import { useEffect, useMemo, useState } from 'react';
import type { PreparedRow } from '../../domain/quality';
import {
  dailyProgramme, DEFAULT_THRESHOLDS, forecastAgeLabel,
  nominalAirflow, startVerdict, summarizeBySeasonMode,
  thresholdsDifferFromFrozenBase, thresholdsToDraft, validateThresholdDraft,
  visibleProgrammeBlockers,
  WEATHER_PLACE,
  type AnalysisFloor, type DailyProgramme, type Forecast, type RegulationSummary,
  type TrialThresholds,
} from '../../domain/regulation';
import { fmt } from '../common';
import type { ConditionsSnapshot } from '../../domain/conditions';
import { modeLabel, seasonLabel, SOURCE_NOTE } from '../../domain/labels';
import { transitionsPlainConclusion } from '../../domain/conclusions';
import { deriveMode2State } from '../../domain/mode2-rule';
import { recentSeasonCode } from '../../domain/history-age';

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
  regulation, recentRows, forecast, forecastTried, conditions,
  connected, liveConditionsAt, liveSalonAt, liveIncomingAt, thresholds, onThresholdsChange,
  onProgrammeJournal, journalOk, journalLines,
}: {
  regulation: RegulationSummary | null;
  recentRows: PreparedRow[];
  forecast: Forecast | null;
  forecastTried: boolean;
  conditions: ConditionsSnapshot | null;
  /** État Bluetooth réel (bannière), pas déduit des conditions. */
  connected: boolean;
  /**
   * Horodatage du plus ancien des flux requis (salon et sondes),
   * undefined si l'un n'a pas encore été reçu : le verdict ne doit
   * pas utiliser l'horodatage d'un autre flux (état VMI) pour
   * déclarer fraîches des mesures salon/entrant anciennes.
   */
  liveConditionsAt: number | undefined;
  /** Horodatages acceptés par mesure, pour la péremption par flux. */
  liveSalonAt?: number | undefined;
  liveIncomingAt?: number | undefined;
  /** Seuils canoniques de la session, détenus par App. */
  thresholds: TrialThresholds;
  /** false = appliqués en session mais non enregistrés durablement. */
  onThresholdsChange: (thresholds: TrialThresholds) => boolean;
  /** Journalise l'annonce affichée, dédupliquée par contenu côté App. */
  onProgrammeJournal?: ((programme: DailyProgramme, seasonCode: number | null) => void) | undefined;
  journalOk?: boolean | null | undefined;
  journalLines?: number | undefined;
}): React.JSX.Element {
  const [draft, setDraft] = useState(() => thresholdsToDraft(thresholds));
  useEffect(() => { setDraft(thresholdsToDraft(thresholds)); }, [thresholds]);
  const [thresholdMessage, setThresholdMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = (): void => setNow(Date.now());
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
    };
  }, []);
  const programme = useMemo(
    () => dailyProgramme(recentRows, forecast, thresholds, now),
    [recentRows, forecast, thresholds, now]);
  // Journal des décisions : seule l'annonce réellement affichée ici
  // est journalisée. Recalcul chaque minute dédupliqué par contenu
  // côté App ; échec de stockage = mode dégradé visible ci-dessous,
  // programme toujours affiché, rien annoncé comme enregistré.
  useEffect(() => {
    onProgrammeJournal?.(programme, recentSeasonCode(recentRows, now));
  }, [programme, recentRows, now, onProgrammeJournal]);
  // Verdict calculé par l'application sur mesures fraîches live
  // seulement : déconnecté ou valeurs anciennes, indisponible dit.
  // « Connecté » vient de la session Bluetooth, jamais de la
  // source des conditions : juste après la connexion (et pendant
  // un transfert historique manuel, polling suspendu), les mesures
  // salon/entrant peuvent ne pas encore être publiées, la source
  // retombe alors sur l'historique et l'ancien code annonçait
  // « pas de connexion » alors que la bannière disait connecté.
  // Les valeurs, elles, ne sont utilisées que si elles sont live.
  const live = conditions?.source === 'live' ? conditions : null;
  const verdict = startVerdict({
    connected,
    at: live ? liveConditionsAt : undefined,
    salonAt: live ? liveSalonAt : undefined,
    incomingAt: live ? liveIncomingAt : undefined,
    salonTempC: live?.indoor.temp ?? null,
    salonRhPct: live?.indoor.rh ?? null,
    incomingTempC: live?.incoming.temp ?? null,
    incomingRhPct: live?.incoming.rh ?? null,
    state: deriveMode2State(recentRows, now),
    // Saison VMI la plus récente de l'historique : elle décide si
    // la nuit bloque (hiver Saison 1) ou peut proposer une
    // fenêtre bornée (été/intersaison douce).
    seasonCode: recentSeasonCode(recentRows, now),
  }, thresholds, now);
  // Un verdict frais remplace le bandeau garde-fou sur valeurs
  // récentes, qui peut contredire la mesure réelle.
  const blockers = visibleProgrammeBlockers(programme.blockers, verdict);
  const seasonComparison = useMemo(
    () => summarizeBySeasonMode(recentRows), [recentRows]);
  const mode1Airflow = nominalAirflow(1);

  const applyThresholds = (next: TrialThresholds): void => {
    if (thresholdsDifferFromFrozenBase(next) && !window.confirm(
      'Ces seuils s’écartent de la base gelée (salon sortie 19 °C, '
      + 'air entrant P1 / extérieur prévu sortie 5 °C, alerte HR 65 %, '
      + 'saturation 95 %, mode 3 2,5 g/m³). Appliquer quand même ?')) {
      setThresholdMessage('Seuils non appliqués : base gelée conservée.');
      return;
    }
    setDraft(thresholdsToDraft(next));
    const saved = onThresholdsChange(next);
    setThresholdMessage(saved
      ? 'Seuils appliqués et enregistrés.'
      : 'Seuils appliqués pour cette session, mais NON enregistrés durablement '
        + '(stockage local indisponible ou plein) : au redémarrage, les anciens '
        + 'seuils reviendront. Graphiques, rapport et sauvegarde utilisent '
        + 'les seuils affichés ici tant que l’application reste ouverte.');
  };
  const applyDraft = (): void => {
    const validated = validateThresholdDraft(draft);
    if (!validated.thresholds) {
      setThresholdMessage(`Seuils non appliqués : ${validated.errors.join(' ; ')}.`);
      return;
    }
    applyThresholds(validated.thresholds);
  };

  return (
    <>
      <h3>Aujourd’hui — décision du jour</h3>
      <div className="card" aria-live="polite">
        {(() => {
          const next = programme.windows.find((w) => w.mode >= 2 && w.end > now);
          return (
            <>
              <p>
                <strong>Annonce du programme :</strong>{' '}
                {next
                  ? `prochaine fenêtre conseillée ${modeLabel(next.mode)} `
                    + `${dayTime(next.start)} → ${hourOnly(next.end)}`
                    + `${next.limit ? ' (marge juste, dans le bruit)' : ' (marge large)'}`
                    + ` — ${next.headline}`
                  : 'aucune fenêtre mode 2 dans les prochaines 24 h — rester en mode 1.'}
              </p>
              <p className="muted small">
                Programme {programme.historyAgeLabel} ; profil salon 7 derniers jours
                ({programme.salonProfileReadings} relevé(s)).
                {' '}Raison principale : {next?.headline ?? blockers[0] ?? programme.sourceReason}.
              </p>
              {verdict.status === 'indisponible'
                ? (
                  <p className="muted small">
                    Synchronise pour obtenir un verdict sur mesures fraîches.
                  </p>
                )
                : verdict.status === 'indetermine'
                  ? <p><strong>Verdict :</strong> {verdict.headline}</p>
                  : <p><strong>Verdict frais :</strong> {verdict.headline}</p>}
            </>
          );
        })()}
      </div>

      {journalOk === false && (
        <p className="warning" aria-live="polite">
          Journal des décisions NON enregistré : stockage local illisible
          ou plein. Le programme ci-dessous reste affiché, mais cette
          annonce n’est pas journalisée et la sauvegarde complète est
          bloquée tant que ça dure. Redémarre l’application ; si le
          message persiste, exporte ce que tu peux depuis Historique
          et Données avant tout effacement.
        </p>
      )}
      {journalOk === true && (
        <p className="muted small">
          Journal des décisions : annonce ci-dessous journalisée
          localement ({journalLines ?? 0} ligne(s) au total, export
          dans Historique et Données).
        </p>
      )}
      <h3>1. Programme prévu (prochaines 24 h, prévision météo du jour)</h3>
      <p className="muted small">
        {programme.source === 'meteo'
          ? `Météo Open-Meteo pour ${WEATHER_PLACE.label}, récupérée ${forecast ? forecastAgeLabel(forecast.fetchedAt, now) : 'à l’ouverture'} (appel unique à l’ouverture, pas de rafraîchissement pendant que l’application reste ouverte ; seules les coordonnées de la commune sortent du téléphone), croisée avec ton salon prévu d’après tes 7 derniers jours à la même heure (${programme.salonProfileReadings} relevé(s), hier comptant double, chauffe habituelle supposée ; l’entrée d’une fenêtre est décidée prudemment, sur un salon atteint environ deux jours sur trois : si ce soir tu ne chauffes pas comme d’habitude, le verdict de démarrage corrigera).`
          : forecastTried
            ? 'Sans réseau ou prévisions indisponibles : programme basé sur l’historique seul (profil par heure), dit explicitement. Il ne connaît pas la météo à venir.'
            : 'Prévisions météo en cours de récupération ; en attendant, programme basé sur l’historique seul.'}
        {' '}Source : {programme.sourceReason}. Programme {programme.historyAgeLabel}.
        {' '}Conseil seulement, jamais automatique : tu changes les
        modes à la main. « Marge large » veut dire que l’écart
        prévu dépasse nettement le seuil, pas que la fenêtre est
        garantie ; « marge juste » veut dire dans le bruit, mode 1 par
        défaut. Dans les deux cas, à confirmer au démarrage sur
        mesures fraîches.
      </p>
      <p className={verdict.status === 'pret' ? '' : 'muted'} aria-live="polite">
        <strong>Verdict de démarrage (calculé par l’application) :</strong>{' '}
        {verdict.headline}
        {verdict.reasons.length > 0
          ? ` ${verdict.reasons.join(' ; ')}.` : ''}
        {verdict.warnings.length > 0
          ? ` ${verdict.warnings.join(' ; ')}.` : ''}
      </p>
      {programme.alerts.map((alert) => (
        <p key={alert} className="warning" aria-live="polite">{alert}.</p>
      ))}
      {blockers.length > 0 && (
        <p className="warning" aria-live="polite">
          Garde-fou actif sur les valeurs récentes : aucune montée de mode proposée tant que ça dure ({blockers.join(' ; ')}). Le programme ci-dessous prévoit le salon par heure (profil 7 j).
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
                    ? 'inconnu à 337 m³ (mode 3 observé en mai à 200 m³)'
                    : `${fmt(window.nominalAirflow, 0)} m³/h`
                      + (window.renewalPerHour !== null
                        ? ` (${fmt(window.renewalPerHour, 2)} vol/h)` : '')
                      + (window.mode !== 1 && mode1Airflow
                        ? `, +${fmt((window.nominalAirflow / mode1Airflow - 1) * 100, 0)} % vs mode 1`
                        : '')}
                </td>
                <td>
                  <strong>{window.headline}</strong>
                  <details className="fold">
                    <summary className="muted small">Détail</summary>
                    <span className="muted small">
                      {window.details.join(' ; ')}.
                      {window.salonTempC !== null
                        ? ` En moyenne sur le créneau : salon prévu ~${fmt(window.salonTempC, 1)} °C`
                          + (window.salonRhPct !== null
                            ? ` / ${fmt(window.salonRhPct, 1)} % HR` : '')
                          + ' (profil de tes 7 derniers jours)'
                          + (window.outdoorTempC !== null
                            ? `, air entrant prévu ~${fmt(window.outdoorTempC, 1)} °C`
                              + (window.outdoorRhPct !== null
                                ? ` / ${fmt(window.outdoorRhPct, 0)} % HR` : '')
                            : '')
                          + '.' : ''}
                      {window.startConditions ? ` ${window.startConditions}` : ''}
                    </span>
                  </details>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className="fold">
        <summary>Modifications en observation, sans pouvoir bloquant</summary>
        <p className="muted small">
          Température prudente par dispersion, annonce limite dès 48 %
          et stock d’humidité lent autour de 9 g/m³ sont définies,
          mais pas encore affichées ni journalisées. Elles ne changent
          pas le verdict frais. Fenêtre nocturne hors hiver : non
          validée. Journal par créneau : annonce journalisée
          localement, confirmation a posteriori branchée,
          preuve sur téléphone à faire.
        </p>
      </details>
      <details className="fold">
        <summary>Seuils de garde-fou (heuristiques réglables)</summary>
        <p className="muted small">
          Brouillon seulement tant que tu n’as pas touché Appliquer :
          vider un champ ne sauvegarde rien. Le verdict frais teste
          l’air entrant P1 mesuré ; le programme teste l’extérieur
          prévu par la météo. Même seuil, deux sources étiquetées.
        </p>
        <div className="actions">
          <label>Air entrant P1 / extérieur prévu, sortie sous (°C){' '}
            <input type="text" inputMode="decimal" value={draft.minOutdoorTempC}
              onChange={(e) => setDraft({ ...draft, minOutdoorTempC: e.target.value })} />
          </label>
          <label>Salon, sortie sous (°C){' '}
            <input type="text" inputMode="decimal" value={draft.minSalonTempC}
              onChange={(e) => setDraft({ ...draft, minSalonTempC: e.target.value })} />
          </label>
          <label>Alerte HR salon au-dessus de (%){' '}
            <input type="text" inputMode="decimal" value={draft.maxSalonRhPct}
              onChange={(e) => setDraft({ ...draft, maxSalonRhPct: e.target.value })} />
          </label>
          <label>Avertissement air entrant P1 saturé dès (% HR){' '}
            <input type="text" inputMode="decimal" value={draft.maxIncomingRhPct}
              onChange={(e) => setDraft({ ...draft, maxIncomingRhPct: e.target.value })} />
          </label>
          <label>Mode 3 (observé en mai à 200 m³, bénéfice actuel non validé) si ΔHA au-delà de (g/m³){' '}
            <input type="text" inputMode="decimal" value={draft.mode3DeltaHa}
              onChange={(e) => setDraft({ ...draft, mode3DeltaHa: e.target.value })} />
          </label>
        </div>
        <div className="actions">
          <button type="button" className="primary" onClick={applyDraft}>
            Appliquer les seuils
          </button>
          <button type="button" onClick={() => applyThresholds({ ...DEFAULT_THRESHOLDS })}>
            Retour à la base gelée
          </button>
        </div>
        {thresholdMessage && <p aria-live="polite">{thresholdMessage}</p>}
        <p className="muted small">
          Règle mode 2 en langage simple, avec les seuils en vigueur :
          mode 1 par défaut. Entrée seulement si salon assez chaud
          (démarrage à {fmt(thresholds.minSalonTempC + 0.5, 1)} °C),
          assez humide (50 % HR ou plus), air entrant plus sec en
          absolu (écart au moins max(1,0 ; 0,09 × écart de
          température) g/m³), air entrant P1 mesuré ou extérieur
          prévu à {fmt(thresholds.minOutdoorTempC + 1, 1)} °C ou plus.
          La nuit ne bloque qu’en hiver (Saison 1), saison inconnue,
          ou si l’air entrant est trop froid ; en été et intersaison
          douce, une fenêtre nocturne bornée est possible sous les
          mêmes garde-fous (non validée sur tes données). Sortie si
          l’humidité redescend à 45 %, salon sous
          {' '}{fmt(thresholds.minSalonTempC, 1)} °C, air entrant sous
          {' '}{fmt(thresholds.minOutdoorTempC, 1)} °C, nuit bloquante,
          écart retombé sous max(0,5 ; 0,045 × écart de température)
          après 1 h, ou fenêtre de 4 h écoulée ; pause de 1 h ensuite,
          puis nouvelle vérification sur mesures fraîches. Air entrant
          saturé dès {fmt(thresholds.maxIncomingRhPct, 0)} % et HR salon
          au-dessus de {fmt(thresholds.maxSalonRhPct, 0)} % :
          avertissement et alerte affichés, pas de blocage silencieux.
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
                  {fmt(mode.share * 100, 0)} % des relevés, débit moyen pondéré{' '}
                  {fmt(mode.weightedAirflow, 0)} m³/h.
                </p>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Palier vitesse</th><th>Part des relevés du mode</th><th>Débit médian</th><th>Relevés</th></tr></thead>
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
            <p><strong>{transitionsPlainConclusion(regulation)}</strong></p>
            <p className="muted small">
              Chiffres : conditions typiques des montées ({regulation.up.count}) : HR salon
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

      <details className="fold">
        <summary><strong>3. Comparaison par saison, puis par mode</strong> — descriptif, non comparable ({recentRows.length} relevé(s), tout l’historique après plancher)</summary>
      <p className="muted small">
        La VMI fournit le code Saison dans chaque relevé : comparer les
        modes sans la saison reviendrait à comparer octobre à décembre.
        Historique analysé depuis le plancher ci-dessus, conditions
        affichées à côté de chaque mode. {SOURCE_NOTE}
        {seasonComparison.unknownSeasonCount > 0
          ? ` ${seasonComparison.unknownSeasonCount} relevé(s) sans code Saison exclu(s) de cette comparaison.`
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
                  <th>Part asséchante des relevés</th>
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
          </details>
    </>
  );
}

export function AnalysisFloorSection({
  analysisFloor, floorExcluded, onAnalysisFloorChange,
}: {
  analysisFloor: AnalysisFloor;
  floorExcluded: number;
  /** false = appliqué en session mais non enregistré durablement. */
  onAnalysisFloorChange: (floor: AnalysisFloor) => boolean;
}): React.JSX.Element {
  const [floorMessage, setFloorMessage] = useState<string | null>(null);
  const applyFloor = (floor: AnalysisFloor): void => {
    setFloorMessage(onAnalysisFloorChange(floor)
      ? null
      : 'Plancher appliqué pour cette session, mais NON enregistré durablement '
        + '(stockage local indisponible ou plein) : au redémarrage, l’ancien '
        + 'plancher reviendra.');
  };
  return (
    <details className="fold">
      <summary>Plancher d’analyse — relevés mal datés exclus</summary>
      
      <div className="actions">
        <label>
          <input type="checkbox" checked={analysisFloor.enabled}
            onChange={(e) => applyFloor(
              { ...analysisFloor, enabled: e.target.checked })} />{' '}
          Ne pas analyser avant le
        </label>
        <input type="date" value={analysisFloor.date} aria-label="Date plancher d’analyse"
          onChange={(e) => {
            if (e.target.value) {
              applyFloor({ ...analysisFloor, date: e.target.value });
            }
          }} />
      </div>
      <p className="muted small">
        {analysisFloor.enabled
          ? `${floorExcluded} relevé(s) antérieur(s) au ${new Date(`${analysisFloor.date}T00:00:00`).toLocaleDateString('fr-FR')} exclu(s) des analyses : journées mal datées par l’horloge de l’époque. Données conservées en local et dans les archives, jamais détruites ; décoche pour tout réinclure.`
          : 'Exclusion désactivée : tous les relevés, y compris mal datés, entrent dans les analyses.'}
      </p>
      {floorMessage && <p className="warning" aria-live="polite">{floorMessage}</p>}
      <p className="muted small">
        Saison 0 (été documenté) n’est jamais exclue : chez toi, le bloc
        observé est un épisode chaud réel de mi-octobre (air entrant
        jusqu’à 28,4 °C, entre deux blocs Saison 2), pas des essais
        d’usine — l’ancienne étiquette venait de la date brute fausse
        (2018). Le plancher de date ci-dessus reste le seul filtre des
        journées mal datées, et le vrai été ne sera pas écarté.
      </p>

    </details>
  );
}
