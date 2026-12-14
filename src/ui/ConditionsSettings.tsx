/**
 * Blocs conditions intérieur/entrant et réglages/état VMI, partagés
 * entre l'Accueil et l'onglet Direct déconnecté. Présentationnels :
 * ils reçoivent les snapshots du domaine (conditions.ts/settings.ts)
 * et étiquettent la source (direct, dernière session, historique)
 * avec sa date pour ne jamais confondre du passé avec du direct.
 */
import type { ConditionsSnapshot } from '../domain/conditions';
import type { SettingsSnapshot } from '../domain/settings';
import { Card, fmt, Icon } from './common';

function sourceLabel(
  source: 'live' | 'session' | 'history', live: string, history: string,
): string {
  if (source === 'live') return live;
  if (source === 'session') return 'Dernière session (non connecté)';
  return history;
}

export function ConditionsBlock({ conditions }: {
  conditions: ConditionsSnapshot;
}): React.JSX.Element {
  return (
    <>
      <div className="conditions-grid">
        <div className="conditions-side">
          <div className="hero-label"><Icon name="home" /> Intérieur (salon supposé)</div>
          <div className="hero-value">{fmt(conditions.indoor.temp)}<small> °C</small></div>
          <p className="conditions-line">
            <Icon name="drop" /> HR {fmt(conditions.indoor.rh, 0)} %
            {' · '}HA {fmt(conditions.indoor.ha, 2)} g/m³
          </p>
        </div>
        <div className="conditions-side">
          <div className="hero-label"><Icon name="wind" /> Extérieur / air entrant (sonde supposée)</div>
          <div className="hero-value">{fmt(conditions.incoming.temp)}<small> °C</small></div>
          <p className="conditions-line">
            <Icon name="drop" /> HR {fmt(conditions.incoming.rh, 0)} %
            {' · '}HA {fmt(conditions.incoming.ha, 2)} g/m³
          </p>
        </div>
        <div className="conditions-side">
          <div className="hero-label">Différence intérieur − entrant</div>
          <p className="conditions-delta">
            ΔT {fmt(conditions.deltaTemp)} °C
            {' · '}ΔHR {fmt(conditions.deltaRh, 0)} pts
            {' · '}ΔHA {fmt(conditions.deltaHa, 2)} g/m³
          </p>
          <p className="muted small">
            ΔHA positif = air entrant plus sec que l’air intérieur.
          </p>
        </div>
      </div>
      <p className="muted small">
        {sourceLabel(conditions.source, 'Valeurs en direct',
          'Dernier relevé historique valide (non connecté)')}
        {' : '}{new Date(conditions.at).toLocaleString('fr-FR')}.
        Humidité absolue calculée (Magnus) ; étiquettes de sondes
        supposées, non prouvées par le constructeur.
      </p>
    </>
  );
}

export function SettingsSection({ settings }: {
  settings: SettingsSnapshot;
}): React.JSX.Element | null {
  // Rangement UX (décision Alexis) : débit et filtre visibles, le reste
  // replié en « Détails » — section toujours séparée des conditions.
  const essential: { label: string; value: string }[] = [];
  const details: { label: string; value: string }[] = [];
  const cards = details;
  const num = (label: string, value: number | null, unit: string, digits = 0): void => {
    if (value !== null) cards.push({ label, value: `${fmt(value, digits)} ${unit}`.trim() });
  };
  const bool = (label: string, value: boolean | null, on: string, off: string): void => {
    if (value !== null) cards.push({ label, value: value ? on : off });
  };
  if (settings.airflowM3h !== null) {
    essential.push({ label: 'Débit théorique', value: `${fmt(settings.airflowM3h, 0)} m³/h` });
  }
  if (settings.filterDays !== null) {
    essential.push({ label: 'Filtre (compteur)', value: `${fmt(settings.filterDays, 0)} j` });
  } else if (settings.filterIndexPct !== null) {
    essential.push({
      label: 'Indice encrassement filtre (brut, sans verdict)',
      value: `${fmt(settings.filterIndexPct, 0)} %`,
    });
  }
  num('Renouvellement', settings.airChangesPerHour, 'vol/h', 2);
  num('Code mode brut (pas la vitesse manuelle)', settings.modeCode, '');
  num('Code vitesse brut', settings.speedCode, '');
  num('Volume logement', settings.volumeM3, 'm³');
  if (settings.filterDays !== null) num('Indice encrassement filtre (brut, sans verdict)', settings.filterIndexPct, '%');
  num('Jours de fonctionnement', settings.operatingDays, 'j');
  bool('Boost', settings.boost, 'Oui', 'Non');
  bool('Surventilation', settings.surventilation, 'Active', 'Inactive');
  if (settings.holiday !== null) {
    cards.push({
      label: 'Vacances',
      value: settings.holiday ? `${settings.vacationDays ?? '—'} j restants` : 'Non',
    });
  }
  bool('Débit fixe', settings.fixedAirflow, 'Oui', 'Non');
  num(settings.source === 'history' ? 'Cons TMax (limite été)' : 'Limite été',
    settings.summerLimitC, '°C');
  if (settings.preheatOn !== null) {
    cards.push({
      label: 'Préchauffage',
      value: settings.preheatOn
        ? `Oui (consigne ${settings.preheatSetpointC ?? '—'} °C)` : 'Non',
    });
  }
  num('Cons Res (brut, signification non documentée)', settings.consRes, '');
  num('Cons HydroR (brut, signification non documentée)', settings.consHydroR, '');
  num('Code Saison (brut, signification non documentée)', settings.seasonCode, '');
  num('Code État système (brut, signification non documentée)', settings.systemStateCode, '');
  num('Code Panne (brut, signification non documentée)', settings.failureCode, '');
  num('Pression moteur', settings.motorPressure, '', 1);
  num('Régime moteur', settings.rpm, 'rpm');
  num('PWM moteur', settings.pwmPerMille, '/1000');
  num('Cons Dp (brut, consigne de pression supposée)', settings.consDp, '');
  num('Préchauffage, taux de fonctionnement', settings.preheatDutyPct, '%');
  num('TRMN (moyenne longue supposée, formule non établie)', settings.trmnC, '°C', 1);
  if (settings.assistantAbsent) cards.push({ label: 'Assistant salon', value: 'Absent au dernier relevé (att=255)' });
  else num('Assistant salon, atténuation brute supposée', settings.assistantAttenuation, '');
  if (settings.softwareVersion) cards.push({ label: 'Version logicielle VMI', value: settings.softwareVersion });
  if (essential.length === 0 && details.length === 0) return null;
  return (
    <section aria-labelledby="reglages-title">
      <h3 id="reglages-title">Réglages / état VMI</h3>
      {essential.length > 0 && (
        <div className="grid">
          {essential.map((card) => (
            <Card key={card.label} label={card.label} value={card.value} />
          ))}
        </div>
      )}
      {details.length > 0 && (
        <details className="fold">
          <summary>Détails : tout l’état VMI ({details.length} valeurs)</summary>
          <div className="grid">
            {details.map((card) => (
              <Card key={card.label} label={card.label} value={card.value} />
            ))}
          </div>
        </details>
      )}
      <p className="muted small">
        {sourceLabel(settings.source, 'Trame d’état en direct',
          'Dernier relevé historique porteur de l’état (non connecté)')}
        {' : '}{new Date(settings.at).toLocaleString('fr-FR')}.
        Codes et consignes rapportés bruts : le code mode n’est pas la
        vitesse manuelle, l’indice d’encrassement est sans verdict, et
        les champs « signification non documentée » ne sont pas interprétés.
        Aucun réglage n’est modifié par l’application.
      </p>
    </section>
  );
}
