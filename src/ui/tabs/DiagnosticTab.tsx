import type { SessionSnapshot } from '../../ble/types';
import type { UpdateCheckResult } from '../../domain/update';
import { isNative } from '../native-services';

export function DiagnosticTab({
  snap, copied, copyDiagnostic, runUpdateCheck, update, updateBusy,
  installUpdate, appInfo, eligibleCount,
}: {
  snap: SessionSnapshot; copied: boolean; copyDiagnostic: () => Promise<void>;
  runUpdateCheck: () => Promise<void>; update: UpdateCheckResult | null;
  updateBusy: string | null; installUpdate: () => Promise<void>;
  appInfo: { versionCode: number; versionName: string } | null;
  eligibleCount: number;
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-label="Diagnostic">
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
            <button type="button" className="primary" onClick={() => void installUpdate()}>
              Installer la version {update.latest.versionCode}
            </button>
          )}
        </div>
      )}
      {isNative() && (
        <p className="muted small" aria-live="polite">
          {update === null ? 'Vérification des mises à jour…'
            : update.status === 'available'
              ? `Mise à jour ${update.latest.versionCode} disponible.`
              : update.status === 'up-to-date'
                ? `Application à jour (version ${update.currentVersionCode}).`
                : 'Vérification de mise à jour impossible pour le moment (réseau ou aucune version publiée).'}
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
