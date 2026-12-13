import type { VmiBleSession } from '../../ble/session';
import type { SessionSnapshot } from '../../ble/types';
import type { PsychroPair } from '../../domain/psychrometry';
import { Card, fmt } from '../common';

export function DirectTab({ session, snap, connected, busy, livePsychro }: {
  session: VmiBleSession; snap: SessionSnapshot; connected: boolean;
  busy: boolean; livePsychro: PsychroPair;
}): React.JSX.Element {
  const { state, room, probes, updatedAt } = snap.data;
  return (
    <section role="tabpanel" aria-label="Données en direct">
      <div className="actions">
        {!connected && (
          <button type="button" className="primary" disabled={busy}
            onClick={() => void session.connect()}>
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
      <p className="muted small">
        Connexion manuelle uniquement. Ferme VMI+ pendant l’essai.
        À la connexion, l’horloge de la VMI est mise à l’heure comme VMI+
        {snap.clockSynced === true ? ' — confirmée ✓'
          : snap.clockSynced === false ? ' — sans confirmation' : ''}.
      </p>
      {!state && !room && !probes && <p className="muted">Aucune donnée reçue pour le moment.</p>}
      <div className="grid">
        {room && <>
          <Card label="Salon (télécommande)" value={`${room.temperature} °C · ${room.humidity} %`} />
          <Card label="Humidité absolue salon" value={`${fmt(livePsychro.haIn, 2)} g/m³`} />
          <Card label="Point de rosée salon" value={`${fmt(livePsychro.dewIn)} °C`} />
        </>}
        {probes && <>
          <Card label="Sonde 1" value={`${probes.firstTemperature} °C · ${probes.firstHumidity} %`} />
          <Card label="Sonde 2 (entrée d’air supposée)"
            value={`${probes.secondTemperature} °C · ${probes.secondHumidity} %`} />
          <Card label="ΔHA salon − entrant" value={`${fmt(livePsychro.deltaHa, 2)} g/m³`} />
        </>}
        {state && <>
          <Card label="Débit théorique" value={`${state.airflowM3h} m³/h`} />
          <Card label="Renouvellement" value={`${state.airChangesPerHour.toFixed(2)} vol/h`} />
          <Card label="Code vitesse brut" value={String(state.rawSpeed)} />
          <Card label="Volume logement" value={`${state.volume} m³`} />
          <Card label="Filtre" value={`${state.filter} j`} />
          <Card label="Jours de fonctionnement" value={`${state.days} j`} />
          <Card label="Boost" value={state.boost ? 'Oui' : 'Non'} />
          <Card label="Surventilation" value={state.surventilation ? 'Active' : 'Inactive'} />
          <Card label="Vacances" value={state.holiday ? `${state.vacationDays} j restants` : 'Non'} />
          <Card label="Débit fixe" value={state.fixedAirflow ? 'Oui' : 'Non'} />
          <Card label="Limite été" value={`${state.summerLimit} °C`} />
          <Card label="Préchauffage"
            value={state.preheatOn ? `Oui (consigne ${state.preheatSetpoint} °C)` : 'Non'} />
        </>}
      </div>
      {updatedAt && (
        <p className="muted small">
          Dernière trame valide : {new Date(updatedAt).toLocaleTimeString('fr-FR')}
        </p>
      )}
      <p className="muted small">
        Méthode : humidité absolue et rosée calculées (Magnus) depuis des
        entrées entières — précision affichée indicative. Étiquettes de
        sondes supposées, non prouvées par le constructeur.
      </p>
    </section>
  );
}
