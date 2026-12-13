import type {
  EnergyEstimate, HourlyProfile, ModeSummary, PeriodAnalysis,
  RapidChange, WeeklyDiagnostic,
} from '../../domain/analysis';
import { usableValue, type PreparedRow, type QualityReport } from '../../domain/quality';
import { TimeChart, type ChartPoint } from '../Charts';
import { Card, fmt, PERIOD_MS, type PeriodId } from '../common';


/** Point de graphique nettoyé : placeholder/pic exclu = trou marqué, jamais la valeur brute. */
function chartPoint(r: PreparedRow, field: Parameters<typeof usableValue>[1]): ChartPoint {
  const v = usableValue(r, field);
  return { t: r.record.t, v, excluded: v === null && r.record[field] !== null };
}

export function AnalysesTab({
  period, setPeriod, periodRows, periodAnalysis, rapids, hourly, modes, energy, weekly,
}: {
  period: PeriodId; setPeriod: (p: PeriodId) => void;
  periodRows: { rows: PreparedRow[]; quality: QualityReport };
  periodAnalysis: PeriodAnalysis; rapids: RapidChange[]; hourly: HourlyProfile[];
  modes: ModeSummary[]; energy: EnergyEstimate; weekly: WeeklyDiagnostic;
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-label="Analyses">
      <fieldset className="actions period-fieldset"><legend className="sr-only">Période</legend>
        {(Object.keys(PERIOD_MS) as PeriodId[]).map((p) => (
          <button key={p} type="button" className={period === p ? 'chip active' : 'chip'}
            aria-pressed={period === p} onClick={() => setPeriod(p)}>
            {p === 'tout' ? 'Tout' : p}
          </button>
        ))}
      </fieldset>
      {periodRows.rows.length === 0
        ? <p className="muted">Aucun relevé sur la période : télécharge l’historique ou importe un export VMI+.</p>
        : <>
          <h3>Hygrométrie</h3>
          <p>{periodAnalysis.verdict}</p>
          <div className="grid">
            <Card label="ΔHA médian" value={`${fmt(periodAnalysis.medianDeltaHa, 2)} g/m³`} />
            <Card label="HR salon médiane" value={`${fmt(periodAnalysis.medianSalonRh, 0)} %`} />
            <Card label="Asséchant" value={`${fmt(periodAnalysis.dryingMs / 3_600_000)} h`} />
            <Card label="Humidifiant" value={`${fmt(periodAnalysis.humidifyingMs / 3_600_000)} h`} />
            <Card label="Neutre" value={`${fmt(periodAnalysis.neutralMs / 3_600_000)} h`} />
            <Card label="Lacunes" value={`${fmt(periodAnalysis.gapMs / 3_600_000)} h`} />
            <Card label="Couverture" value={`${periodAnalysis.coverage} (${periodAnalysis.pairs} paires, ${periodAnalysis.days} j)`} />
            <Card label="Changements rapides HA" value={String(rapids.length)} />
          </div>
          <p className="muted small">
            Méthode et limites : interpolation ΔHA bornée à 2 h, trous jamais
            extrapolés ; seuil ±1 g/m³ de l’ordre de l’incertitude des sondes,
            verdict en « potentiel », jamais causal.
          </p>
          <p className="muted small">
            Graphiques : valeurs suspectes (placeholder 20 °C / 50 %, pics isolés)
            exclues comme dans les analyses ; liaison en pointillés quand elles
            séparent deux mesures, rupture seulement sur vrai trou de données.
            {periodRows.rows.some((r) => r.record.reconstructed)
              ? ` ${periodRows.rows.filter((r) => r.record.reconstructed).length} date(s) reconstruite(s) (horloge VMI fausse) placées par le compteur de fonctionnement.`
              : ''}
          </p>
          <TimeChart title="Humidité relative" unit="%" yMin={0} yMax={100} series={[
            { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => chartPoint(r, 'salonHumidity')) },
            { label: 'Entrée d’air supposée', color: '#e8a13a', points: periodRows.rows.map((r) => chartPoint(r, 'incomingHumidity')) },
            { label: 'Sortie résistances supposée', color: '#1da851', points: periodRows.rows.map((r) => chartPoint(r, 'probeHumidity')) },
          ]} />
          <TimeChart title="Humidité absolue calculée" unit="g/m³" series={[
            { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haIn, excluded: r.psychro.haIn === null })) },
            { label: 'Entrant', color: '#e8a13a', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haOut, excluded: r.psychro.haOut === null })) },
          ]} />
          <TimeChart title="Températures" unit="°C" series={[
            { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => chartPoint(r, 'salonTemp')) },
            { label: 'Entrant', color: '#e8a13a', points: periodRows.rows.map((r) => chartPoint(r, 'incomingTemp')) },
            { label: 'Extérieur', color: '#8a6fd6', points: periodRows.rows.map((r) => chartPoint(r, 'outdoorTemp')) },
          ]} />
          <TimeChart title="Débit rapporté" unit="m³/h" series={[
            { label: 'Débit', color: '#0b6fa4', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.airflow })) },
          ]} />
          <TimeChart title="Régime moteur" unit="tr/min" series={[
            { label: 'Tachy', color: '#1da851', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.rpm })) },
          ]} />

          <h3>Profil horaire ΔHA (médianes)</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Heure</th><th>Relevés</th><th>ΔHA</th><th>HR salon</th></tr></thead>
              <tbody>
                {hourly.filter((h) => h.count > 0).map((h) => (
                  <tr key={h.hour}>
                    <td>{h.hour} h</td><td>{h.count}</td>
                    <td>{fmt(h.deltaHa, 2)}</td><td>{fmt(h.salonRh, 0)} %</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3>Fonctionnement par mode brut</h3>
          <p className="muted small">
            Le mode est un code brut, pas la vitesse manuelle. Comparaison
            observationnelle : météo et occupation non neutralisées.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Mode brut</th><th>Relevés</th><th>Débit méd.</th><th>HR salon</th><th>ΔHA méd.</th><th>Part asséchante</th></tr>
              </thead>
              <tbody>
                {modes.map((m) => (
                  <tr key={m.mode}>
                    <td>{m.mode}</td><td>{m.count}</td>
                    <td>{fmt(m.medianAirflow, 0)} m³/h</td>
                    <td>{fmt(m.medianSalonRh, 0)} %</td>
                    <td>{fmt(m.medianDeltaHa, 2)}</td>
                    <td>{m.dryingShare === null ? '—' : `${Math.round(m.dryingShare * 100)} %`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3>Énergie ventilateur estimée</h3>
          <p>
            {fmt(energy.kwh, 2)} kWh sur {fmt(energy.integratedHours)} h intégrées
            ({energy.excludedIntervals} intervalle(s) exclu(s)).
          </p>
          <p className="muted small">
            Estimation sur points constructeur débit→puissance, pression
            d’installation inconnue, <strong>préchauffage exclu</strong> :
            jamais une consommation totale.
          </p>

          <h3>Diagnostic hebdomadaire</h3>
          <p>{weekly.statement}</p>

          <h3>Qualité des données</h3>
          <p className="muted">
            {periodRows.quality.total} relevés · {periodRows.quality.usablePairs} paires
            exploitables · {periodRows.quality.placeholders} placeholder(s) suspect(s) ·
            {' '}{periodRows.quality.spikes} pic(s) isolé(s) ·
            {' '}{periodRows.quality.implausible} valeur(s) implausible(s) exclue(s) par champ.
          </p>
        </>}
    </section>
  );
}
