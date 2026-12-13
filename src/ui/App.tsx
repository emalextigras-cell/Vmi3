import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { VmiBleSession } from '../ble/session';
import { NativeBluetooth, nativeLocks } from '../ble/native';
import { STATUS_LABELS, type SessionSnapshot } from '../ble/types';
import { formatDiagnostic } from '../domain/diagnostic';
import { historyToCsv } from '../domain/history';
import {
  isEligible, mergeRecords, reconstructClock, recordFromLine, type VmiRecord,
} from '../domain/records';
import { prepareRows } from '../domain/quality';
import {
  analyzePeriods, dailyMedians, estimateFanEnergy, hourlyProfile,
  rapidChanges, summarizeByMode, weeklyDiagnostic,
} from '../domain/analysis';
import { psychroPair } from '../domain/psychrometry';
import { IMPORT_LIMITS, importFile, sha256Hex, type ImportReport } from '../domain/import';
import {
  base64ToBuffer, bufferToBase64, getArchive, listArchives,
  loadImportedRecords, saveArchive, saveImportedRecords, type SourceArchive,
} from '../domain/storage';
import { aiDiagnostic, analyticCsv, makeBackup, parseBackup, textReport } from '../domain/reports';
import { TimeChart } from './Charts';
import { checkForUpdate, type UpdateCheckResult } from '../domain/update';
import {
  isNative, nativeAppInfo, nativeDownloadAndInstall, nativeHistoryService, nativeShareFile,
} from './native-services';

const BUSY: Record<SessionSnapshot['status'], boolean> = {
  idle: false, 'acquiring-lock': true, selecting: true, connecting: true,
  discovering: true, 'enabling-notifications': true, connected: false,
  degraded: false, retrying: true, disconnecting: true, error: false,
};
const TABS = [
  { id: 'direct', label: 'Direct' },
  { id: 'historique', label: 'Historique' },
  { id: 'analyses', label: 'Analyses' },
  { id: 'donnees', label: 'Données' },
  { id: 'diagnostic', label: 'Diagnostic' },
] as const;
type TabId = (typeof TABS)[number]['id'];
type PeriodId = '24h' | '7j' | '30j' | '90j' | 'tout';
const PERIOD_MS: Record<PeriodId, number | null> = {
  '24h': 86_400_000, '7j': 7 * 86_400_000, '30j': 30 * 86_400_000,
  '90j': 90 * 86_400_000, tout: null,
};

async function download(name: string, content: string | ArrayBuffer, type = 'text/plain;charset=utf-8'): Promise<void> {
  // En natif, le blob + <a download> ne fait rien dans la WebView :
  // passer par le sélecteur de partage Android.
  try {
    if (await nativeShareFile(name, content, type.split(';')[0] ?? 'text/plain')) return;
  } catch { /* repli web ci-dessous */ }
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

const fmt = (value: number | null, digits = 1): string =>
  value === null ? '—' : value.toFixed(digits).replace('.', ',');

export function App(): React.JSX.Element {
  const session = useMemo(() => (Capacitor.isNativePlatform()
    ? new VmiBleSession({ bluetooth: new NativeBluetooth(), locks: nativeLocks })
    : new VmiBleSession()), []);
  const [snap, setSnap] = useState<SessionSnapshot>(() => session.snapshot());
  const [tab, setTab] = useState<TabId>('direct');
  const [period, setPeriod] = useState<PeriodId>('30j');
  const [imported, setImported] = useState<VmiRecord[]>([]);
  const [archives, setArchives] = useState<Omit<SourceArchive, 'base64'>[]>([]);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [dataMessage, setDataMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [appInfo, setAppInfo] = useState<{ versionCode: number; versionName: string } | null>(null);
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null);
  const [updateBusy, setUpdateBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const backupRef = useRef<HTMLInputElement>(null);

  useEffect(() => session.subscribe(setSnap), [session]);
  useEffect(() => {
    void loadImportedRecords().then(setImported);
    void listArchives().then(setArchives);
  }, []);

  const runUpdateCheck = useCallback(async (): Promise<void> => {
    const info = appInfo ?? await nativeAppInfo();
    if (!info) return;
    setAppInfo(info);
    setUpdate(await checkForUpdate(info.versionCode));
  }, [appInfo]);

  // Vérification de mise à jour au démarrage (natif uniquement, silencieuse
  // en cas d'échec réseau : le résultat 'unknown' n'affiche pas de bandeau).
  const updateCheckedRef = useRef(false);
  useEffect(() => {
    if (updateCheckedRef.current) return;
    updateCheckedRef.current = true;
    void runUpdateCheck();
  }, [runUpdateCheck]);

  // Service de premier plan Android pendant le transfert historique :
  // sans lui, Android bride l'app en arrière-plan et crée des lacunes.
  const downloading = snap.history.status === 'downloading';
  useEffect(() => {
    if (!downloading) return undefined;
    void nativeHistoryService(true);
    return () => { void nativeHistoryService(false); };
  }, [downloading]);

  const installUpdate = useCallback(async (): Promise<void> => {
    if (update?.status !== 'available') return;
    setUpdateBusy('Téléchargement de la mise à jour… 0 %');
    try {
      await nativeDownloadAndInstall(update.latest.downloadUrl, (percent) => {
        setUpdateBusy(`Téléchargement de la mise à jour… ${percent} %`);
      });
      setUpdateBusy('Installeur Android ouvert : confirme l’installation, tes données sont conservées.');
    } catch (error) {
      setUpdateBusy(error instanceof Error ? error.message : String(error));
    }
  }, [update]);

  const connected = snap.status === 'connected' || snap.status === 'degraded';
  const busy = BUSY[snap.status];
  const history = snap.history;
  const storedRows = history.store.rows;

  const allRecords = useMemo(() => {
    const ble = storedRows
      .map((row) => recordFromLine(row.line, 'ble'))
      .filter((r): r is VmiRecord => r !== null);
    const merged = mergeRecords(reconstructClock([...ble, ...imported]));
    return { ...merged, eligible: merged.records.filter((r) => isEligible(r)) };
  }, [storedRows, imported]);

  const periodRows = useMemo(() => {
    const span = PERIOD_MS[period];
    const last = allRecords.eligible[allRecords.eligible.length - 1];
    const selected = span === null || !last
      ? allRecords.eligible
      : allRecords.eligible.filter((r) => r.t >= last.t - span);
    return prepareRows(selected);
  }, [allRecords, period]);

  const periodAnalysis = useMemo(() => (tab === 'analyses' || tab === 'donnees' ? analyzePeriods(periodRows.rows) : analyzePeriods([])), [periodRows, tab]);
  const weekly = useMemo(
    () => (tab === 'analyses' || tab === 'donnees'
      ? weeklyDiagnostic(prepareRows(allRecords.eligible).rows)
      : weeklyDiagnostic([])), [allRecords, tab]);
  const modes = useMemo(() => (tab === 'analyses' ? summarizeByMode(periodRows.rows) : []), [periodRows, tab]);
  const energy = useMemo(() => estimateFanEnergy(tab === 'analyses' ? periodRows.rows : []), [periodRows, tab]);
  const daily = useMemo(() => (tab === 'historique' ? dailyMedians(periodRows.rows) : []), [periodRows, tab]);
  const hourly = useMemo(() => (tab === 'analyses' ? hourlyProfile(periodRows.rows) : []), [periodRows, tab]);
  const rapids = useMemo(() => (tab === 'analyses' ? rapidChanges(periodRows.rows) : []), [periodRows, tab]);

  const onImport = useCallback(async (file: File): Promise<void> => {
    setDataMessage(null);
    try {
      // Valider avant archivage : ne pas charger/archiver un fichier refusé.
      const isCsv = /\.csv$/i.test(file.name);
      const isXlsx = /\.xlsx$/i.test(file.name);
      if (!isCsv && !isXlsx) throw new Error('Format non pris en charge : CSV ou XLSX VMI+ uniquement.');
      if (isCsv && file.size > IMPORT_LIMITS.csvBytes) throw new Error('CSV refusé : plus de 5 Mio.');
      if (isXlsx && file.size > IMPORT_LIMITS.xlsxBytes) throw new Error('XLSX refusé : plus de 10 Mio.');
      const buffer = await file.arrayBuffer();
      const sha = await sha256Hex(buffer);
      const archived = await saveArchive({
        sha256: sha, fileName: file.name, importedAt: Date.now(),
        size: file.size, base64: bufferToBase64(buffer),
      });
      if (!archived) throw new Error('Archive source non enregistrée (stockage local indisponible ou plein) : import interrompu pour ne pas perdre l’original.');
      const report = await importFile(file);
      const next = [...imported, ...report.records];
      setImported(next);
      if (!await saveImportedRecords(next)) {
        setDataMessage('Attention : relevés importés affichés mais NON enregistrés localement (stockage indisponible ou plein) — ils disparaîtront au redémarrage.');
      }
      setArchives(await listArchives());
      setImportReport(report);
    } catch (error) {
      setDataMessage(error instanceof Error ? error.message : String(error));
    }
  }, [imported]);

  const onRestore = useCallback(async (file: File): Promise<void> => {
    try {
      const restored = parseBackup(await file.text());
      if (restored.importedRecords.length > 0) {
        const next = [...imported, ...restored.importedRecords];
        setImported(next);
        if (!await saveImportedRecords(next)) {
          setDataMessage('Attention : relevés restaurés affichés mais NON enregistrés localement (stockage indisponible ou plein).');
          return;
        }
      }
      const addedLines = restored.historyLines.length
        ? session.restoreHistoryLines(restored.historyLines, restored.historyHeader) : 0;
      setDataMessage(`Restauration ${restored.origin} : `
        + `${restored.importedRecords.length} relevé(s) importé(s), ${addedLines} ligne(s) d’historique ajoutée(s).`);
    } catch (error) {
      setDataMessage(error instanceof Error ? error.message : String(error));
    }
  }, [imported, session]);

  const copyDiagnostic = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(formatDiagnostic(snap, new Date(), __APP_VERSION__));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* journal visible ci-dessous */ }
  };

  const { state, room, probes, updatedAt } = snap.data;
  const livePsychro = psychroPair(
    room?.temperature ?? null, room?.humidity ?? null,
    probes?.secondTemperature ?? null, probes?.secondHumidity ?? null);

  return (
    <main className="app">
      <header>
        <h1>VMI3</h1>
        <p className="subtitle">VMI Purevent — direct, historique, analyses</p>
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

      {update?.status === 'available' && (
        <section className="status" aria-live="polite">
          <div>
            <strong>Mise à jour disponible</strong>
            <div className="muted">
              Version {update.latest.versionCode} publiée
              {update.latest.publishedAt
                ? ` le ${new Date(update.latest.publishedAt).toLocaleDateString('fr-FR')}` : ''}
              {' '}(installée : {update.currentVersionCode}).
              Installation par-dessus, données conservées.
            </div>
            {updateBusy && <div className="muted">{updateBusy}</div>}
            <div className="actions">
              <button type="button" className="primary" onClick={() => void installUpdate()}>
                Télécharger et installer
              </button>
            </div>
          </div>
        </section>
      )}

      <nav className="tabs" aria-label="Sections">
        {TABS.map((t) => (
          <button key={t.id} type="button" className={tab === t.id ? 'tab active' : 'tab'}
            aria-current={tab === t.id ? 'page' : undefined} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'direct' && (
        <section aria-label="Données en direct">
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
      )}

      {tab === 'historique' && (
        <section aria-label="Historique">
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
            {allRecords.eligible.length}
            {allRecords.conflicts > 0 && ` · ${allRecords.conflicts} groupe(s) contradictoire(s) exclu(s)`}
            {allRecords.duplicates > 0 && ` · ${allRecords.duplicates} doublon(s) fusionné(s)`}
          </p>
          {daily.length > 0 && (
            <>
              <h3>Chronologie par journée (médianes, période : {period === 'tout' ? 'tout' : period})</h3>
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
      )}

      {tab === 'analyses' && (
        <section aria-label="Analyses">
          <div className="actions" role="group" aria-label="Période">
            {(Object.keys(PERIOD_MS) as PeriodId[]).map((p) => (
              <button key={p} type="button" className={period === p ? 'chip active' : 'chip'}
                aria-pressed={period === p} onClick={() => setPeriod(p)}>
                {p === 'tout' ? 'Tout' : p}
              </button>
            ))}
          </div>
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
              <TimeChart title="Humidité relative" unit="%" yMin={0} yMax={100} series={[
                { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.salonHumidity })) },
                { label: 'Entrée d’air supposée', color: '#e8a13a', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.incomingHumidity })) },
                { label: 'Sortie résistances supposée', color: '#1da851', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.probeHumidity })) },
              ]} />
              <TimeChart title="Humidité absolue calculée" unit="g/m³" series={[
                { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haIn })) },
                { label: 'Entrant', color: '#e8a13a', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.psychro.haOut })) },
              ]} />
              <TimeChart title="Températures" unit="°C" series={[
                { label: 'Salon', color: '#0b6fa4', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.salonTemp })) },
                { label: 'Entrant', color: '#e8a13a', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.incomingTemp })) },
                { label: 'Extérieur', color: '#8a6fd6', points: periodRows.rows.map((r) => ({ t: r.record.t, v: r.record.outdoorTemp })) },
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
      )}

      {tab === 'donnees' && (
        <section aria-label="Données">
          <h3>Importer un export VMI+</h3>
          <p className="muted small">
            CSV ou XLSX. Le fichier original est archivé tel quel (SHA-256)
            avant parsing ; les doublons contradictoires sont exclus, jamais
            tranchés arbitrairement.
          </p>
          <input ref={fileRef} type="file" accept=".csv,.xlsx" hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void onImport(file);
              e.target.value = '';
            }} />
          <div className="actions">
            <button type="button" className="primary" onClick={() => fileRef.current?.click()}>
              Importer CSV / XLSX
            </button>
          </div>
          {importReport && (
            <p aria-live="polite">
              {importReport.fileName} : {importReport.imported} relevé(s) importé(s)
              sur {importReport.totalRows} ligne(s), {importReport.invalid} invalide(s).
              {importReport.warnings.map((w) => <span key={w} className="warning"> {w}</span>)}
            </p>
          )}
          {archives.length > 0 && (
            <>
              <h3>Archives sources</h3>
              <ul className="journal">
                {archives.map((archive) => (
                  <li key={archive.sha256}>
                    {archive.fileName} · {Math.round(archive.size / 1024)} Ko ·{' '}
                    {new Date(archive.importedAt).toLocaleDateString('fr-FR')}{' '}
                    <button type="button" className="chip" onClick={() => {
                      void getArchive(archive.sha256).then((full) => {
                        if (full) void download(full.fileName, base64ToBuffer(full.base64),
                          'application/octet-stream');
                      });
                    }}>
                      Retélécharger l’original
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}

          <h3>Rapports et exports (période : {period === 'tout' ? 'tout' : period}, réglable dans Analyses)</h3>
          <div className="actions">
            <button type="button" disabled={periodRows.rows.length === 0}
              onClick={() => void download('vmi-analytique.csv', analyticCsv(periodRows.rows),
                'text/csv;charset=utf-8')}>
              CSV analytique
            </button>
            <button type="button" disabled={periodRows.rows.length === 0}
              onClick={() => void download('vmi-rapport.md',
                textReport(periodRows.rows, periodRows.quality, periodAnalysis, weekly.statement),
                'text/markdown;charset=utf-8')}>
              Rapport texte
            </button>
            <button type="button" disabled={periodRows.rows.length === 0}
              onClick={() => void download('vmi-diagnostic-ia.json',
                aiDiagnostic(periodRows.rows, periodRows.quality, periodAnalysis),
                'application/json;charset=utf-8')}>
              Diagnostic IA (JSON assaini)
            </button>
          </div>

          <h3>Sauvegarde</h3>
          <p className="muted small">
            La VMI ne garde que ~800 relevés : sauvegarde régulièrement.
            Restauration compatible Vmi3 v4 et Vmi2 v1-v3.
          </p>
          <input ref={backupRef} type="file" accept=".json" hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void onRestore(file);
              e.target.value = '';
            }} />
          <div className="actions">
            <button type="button" onClick={() => void download(
              `vmi3-sauvegarde-${new Date().toISOString().slice(0, 10)}.json`,
              JSON.stringify(makeBackup(
                imported, storedRows.map((r) => r.line), history.store.header), null, 2),
              'application/json;charset=utf-8')}>
              Télécharger la sauvegarde
            </button>
            <button type="button" onClick={() => backupRef.current?.click()}>
              Restaurer une sauvegarde
            </button>
          </div>
          {dataMessage && <p aria-live="polite">{dataMessage}</p>}

          <h3>Effacement</h3>
          <div className="actions">
            <button type="button" disabled={storedRows.length === 0} onClick={() => {
              if (window.confirm('Effacer l’historique BLE local ? Les archives sources sont conservées.')) {
                session.clearHistory();
              }
            }}>
              Effacer l’historique BLE local
            </button>
            <button type="button" disabled={imported.length === 0} onClick={() => {
              if (window.confirm('Effacer les relevés importés ? Les archives sources sont conservées.')) {
                setImported([]);
                void saveImportedRecords([]).then((ok) => {
                  if (!ok) setDataMessage('Effacement non enregistré localement : les imports peuvent réapparaître au redémarrage.');
                });
              }
            }}>
              Effacer les imports
            </button>
          </div>
        </section>
      )}

      {tab === 'diagnostic' && (
        <section aria-label="Diagnostic">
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
            Relevés exploitables : {allRecords.eligible.length}.
          </p>
          <ol className="journal">
            {snap.diagnostic.slice(-40).map((entry, i) => (
              <li key={`${entry.at}-${i}`}>
                <code>{entry.step}</code> {entry.message}
                {entry.durationMs !== undefined && (
                  <span className="muted"> ({entry.durationMs} ms)</span>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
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
