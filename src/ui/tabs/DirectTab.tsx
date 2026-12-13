import { useEffect, useState } from 'react';
import type { VmiBleSession } from '../../ble/session';
import type { SessionSnapshot } from '../../ble/types';
import {
  STALE_FLUX_MS, formatAge, isFluxStale, type LiveFlux,
} from '../../domain/live';
import type { PsychroPair } from '../../domain/psychrometry';
import { Card, fmt } from '../common';

const FLUX_LABELS: Record<LiveFlux, string> = {
  room: 'Salon', probes: 'Sondes', state: 'État VMI',
};

export function DirectTab({ session, snap, connected, busy, livePsychro }: {
  session: VmiBleSession; snap: SessionSnapshot; connected: boolean;
  busy: boolean; livePsychro: PsychroPair;
}): React.JSX.Element {
  const { state, room, probes, updatedAt, rejected } = snap.data;
  // Tick local 1 s : les âges de flux vieillissent à l'écran sans
  // re-rendre le reste de l'app (état local à cet onglet).
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  // Pendant un transfert d'historique le polling est suspendu : les flux
  // vieillissent légitimement, pas d'alerte « figé ».
  const suspended = snap.history.status === 'downloading';
  const fluxAt: Record<LiveFlux, number | undefined> = {
    room: snap.data.roomAt, probes: snap.data.probesAt, state: snap.data.stateAt,
  };
  const stale = (flux: LiveFlux): boolean => isFluxStale(fluxAt[flux], now, {
    connected, suspended, connectedAt: snap.connectedAt,
  });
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
      {(connected || updatedAt !== undefined) && (
        <p className="muted small">
          Fraîcheur des flux : {(Object.keys(FLUX_LABELS) as LiveFlux[]).map((flux, i) => (
            <span key={flux}>
              {i > 0 ? ' · ' : ''}
              {FLUX_LABELS[flux]} : {formatAge(fluxAt[flux], now)}
              {stale(flux) && <strong className="warning"> — figé ?</strong>}
            </span>
          ))}
          {suspended && ' (transfert d’historique en cours : polling suspendu)'}
          <br />
          « Figé » = plus de {STALE_FLUX_MS / 1000} s sans trame du flux alors
          que connecté (seuil heuristique ; polling environ toutes les 12 s).
        </p>
      )}
      {rejected && rejected.length > 0 && (
        <div className="warning small">
          {rejected.map((r) => (
            <p key={r.field}>
              Valeur écartée ({r.reason === 'jump' ? 'saut suspect' : 'hors plage plausible'}) :{' '}
              {r.label} brute {r.rawValue} {r.unit}
              {r.acceptedValue !== null
                ? `, affichée ${r.acceptedValue} ${r.unit}`
                : ', aucune valeur acceptée pour l’instant'}
              {' '}({formatAge(r.at, now)}).
              {r.reason === 'jump' && ' Acceptée si la trame suivante la confirme.'}
            </p>
          ))}
        </div>
      )}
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
      <p className="muted small">
        Méthode : humidité absolue et rosée calculées (Magnus) depuis des
        entrées entières — précision affichée indicative. Étiquettes de
        sondes supposées, non prouvées par le constructeur. Températures et
        humidités filtrées anti-saut (saut de plus de 10 °C / 30 points écarté
        sauf confirmation par la trame suivante ; valeur brute signalée
        ci-dessus le cas échéant).
      </p>
    </section>
  );
}
