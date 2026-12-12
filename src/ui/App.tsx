import { useEffect, useMemo, useState } from 'react';
import { VmiBleSession } from '../ble/session';
import { STATUS_LABELS, type SessionSnapshot } from '../ble/types';
import { formatDiagnostic } from '../domain/diagnostic';

const BUSY = new Set(['acquiring-lock', 'selecting', 'connecting', 'discovering', 'enabling-notifications', 'retrying', 'disconnecting']);

export function App(): React.JSX.Element {
  const session = useMemo(() => new VmiBleSession(), []);
  const [snap, setSnap] = useState<SessionSnapshot>(() => session.snapshot());
  const [copied, setCopied] = useState(false);

  useEffect(() => session.subscribe(setSnap), [session]);

  const connected = snap.status === 'connected' || snap.status === 'degraded';
  const busy = BUSY.has(snap.status);
  const { state, room, probes, updatedAt } = snap.data;

  const copyDiagnostic = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(formatDiagnostic(snap));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* presse-papiers indisponible : le journal reste visible ci-dessous */ }
  };

  return (
    <main className="app">
      <header>
        <h1>VMI3</h1>
        <p className="subtitle">VMI Purevent — données en direct</p>
      </header>

      <section className={`status status-${snap.status}`} aria-live="polite">
        <span className="dot" aria-hidden="true" />
        <div>
          <strong>{STATUS_LABELS[snap.status]}</strong>
          {snap.deviceName && <div className="muted">{snap.deviceName}</div>}
          {snap.statusDetail && busy && <div className="muted">{snap.statusDetail}</div>}
          {snap.degradedReasons.map((r) => <div key={r} className="warning">{r}</div>)}
          {snap.lastError && snap.status === 'error' && <div className="error">{snap.lastError}</div>}
        </div>
      </section>

      <div className="actions">
        {!connected && (
          <button type="button" className="primary" disabled={busy} onClick={() => void session.connect()}>
            {busy ? 'En cours…' : snap.hasKnownDevice ? 'Reconnecter à la VMI' : 'Se connecter à la VMI'}
          </button>
        )}
        {!connected && !busy && snap.hasKnownDevice && (
          <button type="button" onClick={() => void session.connect({ reselect: true })}>
            Choisir un autre appareil
          </button>
        )}
        {(connected || snap.status === 'error') && (
          <button type="button" disabled={busy} onClick={() => void session.disconnect()}>
            Se déconnecter
          </button>
        )}
      </div>
      <p className="muted small">Connexion manuelle uniquement, dans Chrome Android. Ferme VMI+ et les autres onglets VMI pendant l’essai.</p>

      <section aria-label="Données en direct">
        <h2>Données en direct</h2>
        {!state && !room && !probes && <p className="muted">Aucune donnée reçue pour le moment.</p>}
        <div className="grid">
          {state && <>
            <Card label="Débit" value={`${state.airflowM3h} m³/h`} />
            <Card label="Renouvellement" value={`${state.airChangesPerHour.toFixed(2)} vol/h`} />
            <Card label="Vitesse (code)" value={String(state.rawSpeed)} />
            <Card label="Volume logement" value={`${state.volume} m³`} />
            <Card label="Filtre" value={`${state.filter} j`} />
            <Card label="Boost" value={state.boost ? 'Oui' : 'Non'} />
            <Card label="Surventilation" value={state.surventilation ? 'Active' : 'Inactive'} />
            <Card label="Préchauffage" value={state.preheatOn ? `Oui (consigne ${state.preheatSetpoint} °C)` : 'Non'} />
          </>}
          {room && <>
            <Card label="Température pièce" value={`${room.temperature} °C`} />
            <Card label="Humidité pièce" value={`${room.humidity} %`} />
          </>}
          {probes && <>
            <Card label="Sonde 1" value={`${probes.firstTemperature} °C · ${probes.firstHumidity} %`} />
            <Card label="Sonde 2" value={`${probes.secondTemperature} °C · ${probes.secondHumidity} %`} />
          </>}
        </div>
        {updatedAt && <p className="muted small">Dernière trame valide : {new Date(updatedAt).toLocaleTimeString('fr-FR')}</p>}
      </section>

      <section aria-label="Diagnostic">
        <h2>Diagnostic</h2>
        <button type="button" onClick={() => void copyDiagnostic()}>
          {copied ? 'Copié ✓' : 'Copier le diagnostic'}
        </button>
        <ol className="journal">
          {snap.diagnostic.slice(-30).map((entry, i) => (
            <li key={`${entry.at}-${i}`}>
              <code>{entry.step}</code> {entry.message}
              {entry.durationMs !== undefined && <span className="muted"> ({entry.durationMs} ms)</span>}
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}

function Card({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="card">
      <div className="card-label">{label}</div>
      <div className="card-value">{value}</div>
    </div>
  );
}
