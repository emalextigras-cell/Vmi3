import type { VmiBleSession } from '../../ble/session';
import type { HistorySnapshot } from '../../ble/types';
import { historyToCsv } from '../../domain/history';
import type { DailyMedian } from '../../domain/analysis';
import { DayPills, download, fmt } from '../common';

export function HistoriqueTab({
  session, history, connected, storedRows, eligibleCount, conflicts, duplicates, daily, periodLabel,
}: {
  session: VmiBleSession; history: HistorySnapshot; connected: boolean;
  storedRows: HistorySnapshot['store']['rows']; eligibleCount: number;
  conflicts: number; duplicates: number; daily: DailyMedian[]; periodLabel: string;
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-label="Historique">
      <p className="muted small">
        Le téléchargement complet prend plusieurs minutes : <strong>garde
        l’application au premier plan, écran allumé</strong> — en arrière-plan,
        Android bride le transfert et crée des lacunes. Ne déconnecte pas ;
        le polling est suspendu pendant le transfert. Le compteur annoncé
        (824) est la taille du tampon VMI, pas forcément le nombre de lignes
        occupées : la fin peut arriver par inactivité, lignes conservées.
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
      <p className="muted">
        Relevés exploitables (BLE + imports, dates reconstruites marquées) :{' '}
        {eligibleCount}
        {conflicts > 0 && ` · ${conflicts} groupe(s) contradictoire(s) exclu(s)`}
        {duplicates > 0 && ` · ${duplicates} doublon(s) fusionné(s)`}
      </p>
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
        </>
      )}
    </section>
  );
}
