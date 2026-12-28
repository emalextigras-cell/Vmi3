import type { VmiBleSession } from '../../ble/session';
import type { HistorySnapshot } from '../../ble/types';
import {
  abandonedPartialCount, activePartialCount, historyRetentionLevel,
  historyToCsv, HISTORY_MAX_ROWS, HISTORY_WARN_ROWS,
} from '../../domain/history';
import type { FalseClockExcluded } from '../../domain/records';
import { download } from '../common';

export function HistoriqueTab({
  session, history, connected, storedRows, eligibleCount, conflicts, duplicates,
  falseClock, dataOperationLabel,
}: {
  session: VmiBleSession; history: HistorySnapshot; connected: boolean;
  storedRows: HistorySnapshot['store']['rows']; eligibleCount: number;
  conflicts: number; duplicates: number; falseClock: FalseClockExcluded;
  dataOperationLabel: string | null;
}): React.JSX.Element {
  const dataBusy = dataOperationLabel !== null;
  return (
    <section aria-label="Historique">
      <p className="muted small">
        <strong>Garde l’application au premier plan, écran allumé</strong>{' '}
        pendant le transfert : en arrière-plan, Android
        bride le transfert et crée des lacunes.
      </p>
      <p className="muted small">
        Historique à part : rien ne se télécharge à la connexion.
        Lance le transfert ici quand tu veux analyser ; pendant le
        transfert et le flood résiduel, les mesures directes sont en
        pause.
      </p>
      <div className="actions">
        <button type="button" className="primary"
          disabled={!connected || history.status === 'downloading' || dataBusy}
          onClick={() => void session.downloadHistory()}>
          {history.status === 'downloading' ? 'Téléchargement en cours…' : dataBusy ? `${dataOperationLabel} en cours…` : 'Télécharger l’historique'}
        </button>
        {history.status === 'downloading' && (
          <button type="button" onClick={() => session.cancelHistory()}>Terminer et conserver les lignes reçues</button>
        )}
        <button type="button" className="secondary"
          disabled={!connected || history.status === 'downloading' || dataBusy}
          onClick={() => { if (window.confirm('Tout retélécharger relit tout le tampon VMI, prend plusieurs minutes et met les mesures directes en pause pendant le transfert et le flood résiduel. Continuer ?')) void session.downloadHistory(true); }}>
          Tout retélécharger (plusieurs minutes)
        </button>
        <button type="button"
          disabled={storedRows.length === 0 || history.status === 'downloading'
            || dataBusy || history.storageState === 'loading'}
          onClick={() => void download(
            `vmi-historique-${new Date().toISOString().slice(0, 10)}.csv`,
            historyToCsv(history.store), 'text/csv;charset=utf-8')}>
          Exporter CSV brut ({storedRows.length})
        </button>
      </div>
      {history.status === 'downloading' && history.announced !== null && history.announced > 0 && (
        <progress aria-label="Progression du téléchargement de l’historique"
          value={Math.min(history.receivedRows, history.announced)}
          max={history.announced} style={{ width: '100%' }} />
      )}
      <p className="muted" aria-live={history.status === 'downloading' ? 'off' : 'polite'}>
        {history.status === 'downloading'
          ? `${history.receivedRows} lignes reçues`
            + (history.announced !== null
              ? ` (tampon annoncé : ${history.announced} emplacements maximum, pas un pourcentage de lignes occupées)` : '')
            + ` · ${history.fragments} fragments`
            + (history.gaps > 0 ? ` · ${history.gaps} incident(s) de réception` : '')
            + ' · garde l’application au premier plan'
          : history.message ?? (storedRows.length > 0
            ? `${storedRows.length} lignes BLE en local, de ${storedRows[storedRows.length - 1]?.date} à ${storedRows[0]?.date}.`
            : history.storageState === 'loading'
              ? 'Chargement de l’historique local…'
              : 'Aucun historique téléchargé pour le moment.')}
      </p>
      <details className="fold">
        <summary>Comment se passe le téléchargement</summary>
        <p className="muted small">
          Ne déconnecte pas ; le polling est suspendu pendant le transfert.
          Le compteur annoncé (824) est la taille du tampon VMI, pas
          forcément le nombre de lignes occupées : la fin peut arriver par
          inactivité, lignes conservées. Le téléchargement s’arrête dès
          la borne fiable (3 lignes certifiées consécutives déjà connues,
          dates plausibles) : le segment jusqu’à la borne est certifié
          s’il est propre, sinon le transfert suivant réessaie ce segment
          court. « Tout retélécharger » relit tout le tampon sans arrêt
          anticipé, pour tenter les anciennes lignes partielles situées
          sous la borne.
        </p>
      </details>
      <p className="muted small">
        Conservation : {storedRows.length} relevé(s) BLE dans IndexedDB, plafond{' '}
        {HISTORY_MAX_ROWS.toLocaleString('fr-FR')} (alerte dès{' '}
        {HISTORY_WARN_ROWS.toLocaleString('fr-FR')}). Aucune suppression
        automatique, jamais : au plafond, l’app continue d’enregistrer et te
        prévient — exporte le CSV ou une sauvegarde, puis efface manuellement
        ci-dessous si tu veux repartir de zéro.
      </p>
      {historyRetentionLevel(storedRows.length) !== 'ok' && (
        <p className="warning" aria-live="polite">
          {historyRetentionLevel(storedRows.length) === 'full'
            ? 'Plafond de conservation atteint : exporte l’historique maintenant, puis efface-le manuellement ci-dessous.'
            : 'Historique presque plein : pense à exporter une sauvegarde.'}
        </p>
      )}
      {(activePartialCount(history.store) > 0
        || abandonedPartialCount(history.store) > 0) && (
        <p className="muted small">
          Lignes partielles : {activePartialCount(history.store)} conservée(s)
          {abandonedPartialCount(history.store) > 0
            && `, ${abandonedPartialCount(history.store)} abandonnée(s) conservée(s)`}.
          Une partielle vient d’un transfert interrompu ou lacunaire.
          Celles situées avant la borne sont recollectées et certifiées
          si le segment est propre ; celles situées sous la borne sont
          conservées en local et dans l’export, comptées ici, et ne
          bloquent pas la synchronisation. « Tout retélécharger » tente
          leur récupération ; si une traversée complète propre ne les
          reçoit plus, elles sont marquées abandonnées (plus dans le
          tampon VMI), toujours conservées.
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
    </section>
  );
}
