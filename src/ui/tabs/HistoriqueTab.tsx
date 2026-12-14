import type { VmiBleSession } from '../../ble/session';
import type { HistorySnapshot } from '../../ble/types';
import {
  abandonedPartialCount, activePartialCount, historyRetentionLevel,
  historyToCsv, HISTORY_MAX_ROWS, HISTORY_WARN_ROWS,
} from '../../domain/history';
import type { DailyMedian } from '../../domain/analysis';
import type { FalseClockExcluded } from '../../domain/records';
import { DayPills, download, fmt } from '../common';

export function HistoriqueTab({
  session, history, connected, storedRows, eligibleCount, conflicts, duplicates,
  falseClock, daily, periodLabel,
}: {
  session: VmiBleSession; history: HistorySnapshot; connected: boolean;
  storedRows: HistorySnapshot['store']['rows']; eligibleCount: number;
  conflicts: number; duplicates: number; falseClock: FalseClockExcluded;
  daily: DailyMedian[]; periodLabel: string;
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-label="Historique">
      <p className="muted small">
        <strong>Garde l’application au premier plan, écran allumé</strong>{' '}
        pendant le transfert (plusieurs minutes) : en arrière-plan, Android
        bride le transfert et crée des lacunes.
      </p>
      <div className="actions">
        <button type="button" className="primary"
          disabled={!connected || history.status === 'downloading'}
          onClick={() => void session.downloadHistory()}>
          {history.status === 'downloading' ? 'Téléchargement en cours…' : 'Télécharger l’historique'}
        </button>
        {history.status === 'downloading' && (
          <button type="button" onClick={() => session.cancelHistory()}>Terminer et conserver les lignes reçues</button>
        )}
        <button type="button" className="secondary"
          disabled={!connected || history.status === 'downloading'}
          onClick={() => void session.downloadHistory(true)}>
          Tout retélécharger (plusieurs minutes)
        </button>
        <button type="button" disabled={storedRows.length === 0}
          onClick={() => void download(
            `vmi-historique-${new Date().toISOString().slice(0, 10)}.csv`,
            historyToCsv(history.store), 'text/csv;charset=utf-8')}>
          Exporter CSV brut ({storedRows.length})
        </button>
      </div>
      {history.status === 'downloading' && history.announced !== null && history.announced > 0 && (
        <progress value={history.receivedRows} max={history.announced} style={{ width: '100%' }} />
      )}
      <p className="muted" aria-live="polite">
        {history.status === 'downloading'
          ? `${history.receivedRows}${history.announced !== null ? `/${history.announced}` : ''} lignes reçues`
            + (history.announced ? ` (${Math.min(100, Math.round(history.receivedRows / history.announced * 100))} %)` : '')
            + ` · ${history.fragments} fragments`
            + (history.gaps > 0 ? ` · ${history.gaps} incident(s) de réception` : '')
            + ' · garde l’application au premier plan'
          : history.message ?? (storedRows.length > 0
            ? `${storedRows.length} lignes BLE en local, de ${storedRows[storedRows.length - 1]?.date} à ${storedRows[0]?.date}.`
            : 'Aucun historique téléchargé pour le moment.')}
      </p>
      <details className="fold">
        <summary>Comment se passe le téléchargement</summary>
        <p className="muted small">
          Ne déconnecte pas ; le polling est suspendu pendant le transfert.
          Le compteur annoncé (824) est la taille du tampon VMI, pas
          forcément le nombre de lignes occupées : la fin peut arriver par
          inactivité, lignes conservées. Après un transfert interrompu ou
          lacunaire, le téléchargement suivant traverse les lignes déjà
          connues pour récupérer celles qui manquent ; « Tout
          retélécharger » relit tout le tampon sans arrêt anticipé, si tu
          soupçonnes encore des lignes manquantes.
        </p>
      </details>
      <p className="muted small">
        Conservation : {storedRows.length} relevé(s) BLE dans IndexedDB, plafond{' '}
        {HISTORY_MAX_ROWS.toLocaleString('fr-FR')} (alerte dès{' '}
        {HISTORY_WARN_ROWS.toLocaleString('fr-FR')}). Aucune suppression
        automatique, jamais : au plafond, l’app continue d’enregistrer et te
        prévient — exporte le CSV ou une sauvegarde, puis efface manuellement
        dans Données si tu veux repartir de zéro.
      </p>
      {historyRetentionLevel(storedRows.length) !== 'ok' && (
        <p className="warning" aria-live="polite">
          {historyRetentionLevel(storedRows.length) === 'full'
            ? 'Plafond de conservation atteint : exporte l’historique maintenant, puis efface-le manuellement dans Données.'
            : 'Historique presque plein : pense à exporter une sauvegarde.'}
        </p>
      )}
      {(activePartialCount(history.store) > 0
        || abandonedPartialCount(history.store) > 0) && (
        <p className="muted small">
          Lignes partielles : {activePartialCount(history.store)} récupérable(s)
          {abandonedPartialCount(history.store) > 0
            && `, ${abandonedPartialCount(history.store)} abandonnée(s)`}.
          Une partielle vient d’un transfert interrompu ou lacunaire ; le
          téléchargement suivant traverse tout le tampon pour récupérer les
          lignes manquantes. Si une traversée complète propre ne la reçoit
          plus, elle n’est plus dans le tampon VMI : elle est marquée
          abandonnée, conservée en local et dans l’export, mais elle ne
          force plus une traversée complète à chaque transfert.
        </p>
      )}
      {history.storageState === 'loading' && (
        <p className="muted" aria-live="polite">Chargement de l’historique local…</p>
      )}
      {history.storageError && (
        <p className="warning" aria-live="polite">{history.storageError}</p>
      )}
      <p className="muted">
        Relevés exploitables (BLE + imports, dates reconstruites marquées) :{' '}
        {eligibleCount}
        {conflicts > 0 && ` · ${conflicts} groupe(s) contradictoire(s) exclu(s)`}
        {duplicates > 0 && ` · ${duplicates} doublon(s) fusionné(s)`}
      </p>
      {falseClock.count > 0 && (
        <p className="warning" aria-live="polite">
          {falseClock.count} relevé(s) exclu(s) des écrans : date d’horloge
          VMI fausse non reconstruite
          {falseClock.lastRawDate && ` (dernière date brute : ${falseClock.lastRawDate})`}.
          Les lignes sont conservées en local et dans l’export CSV brut ;
          elles redeviendront visibles si un relevé à date plausible permet
          de les replacer.
        </p>
      )}
      {falseClock.futureCount > 0 && (
        <p className="warning" aria-live="polite">
          {falseClock.futureCount} relevé(s) daté(s) dans le futur, non
          affiché(s) comme mesure présente
          {falseClock.futureAdvanceMinutes !== null
            && ` : l’horloge qui les a datés est en avance d’au moins ~${falseClock.futureAdvanceMinutes} min`}
          . Conservés en local, ils deviendront visibles quand l’heure
          réelle rattrapera leur horodatage ; l’heure des relevés
          reconstruits reste approximative.
        </p>
      )}
      {daily.length > 0 && (
        <>
          <h3>Chronologie par journée (médianes, période : {periodLabel})</h3>
          <DayPills label="Résumés quotidiens"
            days={daily.slice(-31).map((d) => {
              const date = new Date(`${d.day}T12:00:00`);
              return {
                key: d.day,
                name: date.toLocaleDateString('fr-FR', { weekday: 'short' }),
                date: date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }),
                main: d.salonTemp === null ? '—' : `${fmt(d.salonTemp)}°`,
                sub: d.salonRh === null ? 'HR —' : `HR ${fmt(d.salonRh, 0)} %`,
              };
            })} />
          <details className="fold">
            <summary>Tableau par journée</summary>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Jour</th><th>Relevés</th><th>HR salon</th><th>T salon</th><th>ΔHA</th></tr>
              </thead>
              <tbody>
                {daily.slice(-31).reverse().map((d) => (
                  <tr key={d.day}>
                    <td>{d.day}</td><td>{d.count}</td>
                    <td>{fmt(d.salonRh, 0)} %</td><td>{fmt(d.salonTemp)} °C</td>
                    <td>{fmt(d.deltaHa, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </details>
        </>
      )}
    </section>
  );
}
