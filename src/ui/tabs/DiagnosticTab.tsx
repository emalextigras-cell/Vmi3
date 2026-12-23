import type { SessionSnapshot } from '../../ble/types';
import { updateCheckMessage, type UpdateCheckResult } from '../../domain/update';
import { isNative } from '../native-services';
import { CodeAlerts } from '../common';
import type { CodeAlert } from '../../domain/surveillance';

export function DiagnosticTab({
  snap, copied, copyDiagnostic, runUpdateCheck, update, updateBusy, updateInstalling,
  installUpdate, appInfo, eligibleCount, alerts,
}: {
  snap: SessionSnapshot; copied: boolean; copyDiagnostic: () => Promise<void>;
  runUpdateCheck: () => Promise<void>; update: UpdateCheckResult | null;
  updateBusy: string | null; updateInstalling: boolean; installUpdate: () => Promise<void>;
  appInfo: { versionCode: number; versionName: string } | null;
  eligibleCount: number;
  alerts?: CodeAlert[] | undefined;
}): React.JSX.Element {
  return (
    <section aria-label="Diagnostic">
      <CodeAlerts alerts={alerts} />
      <div className="actions">
        <button type="button" onClick={() => void copyDiagnostic()}>
          {copied ? 'Copié ✓' : 'Copier le diagnostic'}
        </button>
      </div>
      {isNative() && (
        <div className="actions">
          <button type="button" onClick={() => void runUpdateCheck()}>
            Vérifier les mises à jour
          </button>
          {update?.status === 'available' && (
            <button type="button" className="primary" disabled={updateInstalling} onClick={() => void installUpdate()}>
              {updateInstalling ? 'Téléchargement en cours…' : `Installer la version ${update.latest.versionCode}`}
            </button>
          )}
        </div>
      )}
      {isNative() && (
        <p className="muted small" aria-live="polite">
          {update === null
            ? 'Vérification des mises à jour en cours…'
            : updateCheckMessage(update)}
          {updateBusy ? ` ${updateBusy}` : ''}
        </p>
      )}
      <p className="muted small">
        Version : {__APP_VERSION__}
        {appInfo ? ` · build Android ${appInfo.versionCode} (${appInfo.versionName})` : ''}
        {' '}· Verrou d’écran : {snap.wakeLockHeld ? 'tenu' : 'non tenu'}
        {snap.wakeLockSupported ? '' : ' (non supporté ici)'}.
        Relevés exploitables : {eligibleCount}.
      </p>
      {snap.history.clockJournal.length > 0 && (
        <details className="fold">
          <summary>
            Journal du décalage d’horloge historique ({snap.history.clockJournal.length} transfert(s))
          </summary>
          <p className="muted small">
            À chaque téléchargement : heure réelle de réception de la première
            ligne et sa date brute. L’écart d’heure du jour est une borne
            d’avance, pas une correction : aucune heure n’est modifiée.
          </p>
          <ol className="journal">
            {[...snap.history.clockJournal].reverse().map((entry) => (
              <li key={`${entry.receivedAt}-${entry.rawDate}`}>
                Reçu le {new Date(entry.receivedAt).toLocaleString('fr-FR')} ·
                date brute {entry.rawDate} · écart d’heure du jour{' '}
                {entry.timeOfDayAdvanceMinutes >= 0 ? '+' : ''}
                {entry.timeOfDayAdvanceMinutes} min
                {entry.durationDays !== null ? ` · compteur ${entry.durationDays} j` : ''}
              </li>
            ))}
          </ol>
        </details>
      )}
      <ol className="journal">
        {snap.diagnostic.slice(-40).map((entry) => (
          <li key={`${entry.at}-${entry.step}-${entry.message}`}>
            <code>{entry.step}</code> {entry.message}
            {entry.durationMs !== undefined && (
              <span className="muted"> ({entry.durationMs} ms)</span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
