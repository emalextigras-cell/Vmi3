import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { VmiBleSession } from '../ble/session';
import { NativeBluetooth, nativeLocks } from '../ble/native';
import { STATUS_LABELS, type SessionSnapshot } from '../ble/types';
import { formatDiagnostic } from '../ble/diagnostic';
import {
  falseClockExcluded, isEligible, mergeRecords, reconstructClock, recordFromLine, type VmiRecord,
} from '../domain/records';
import { prepareRows } from '../domain/quality';
import {
  analyzePeriods, dailyMedians, dryingHours, estimateFanEnergy, hourlyProfile,
  rapidChanges, weeklyDiagnostic,
} from '../domain/analysis';
import { psychroPair } from '../domain/psychrometry';
import { latestConditions } from '../domain/conditions';
import { latestSettings } from '../domain/settings';
import { IMPORT_LIMITS, importFile, sha256Hex, type ImportReport } from '../domain/import';
import {
  backupExportGate, base64ToBuffer, bufferToBase64, getArchive, listArchives,
  appendDecisionJournal, loadClockJournalStrict, loadDecisionJournal,
  loadImportedRecords, loadLastBackupExportAt, saveArchiveChecked,
  saveImportedRecords, saveLastBackupExportAt, type SourceArchive,
} from '../domain/storage';
import {
  BACKUP_MAX_FILE_BYTES, BACKUP_MAX_JSON_BYTES, makeBackup, parseBackup,
} from '../domain/reports';
import { DataOperationLock, type DataOperation } from '../domain/data-operation';
import {
  analysisRowsChanged, canRefreshAnalysisRows, snapshotAnalysisRows,
} from '../domain/analysis-cache';
import { backupExportAllowed, importedLoadExclusion } from '../domain/backup-export';
import { dedupeRecords } from '../domain/records';
import { exportFile, type ExportAction, type PeriodId } from './common';
import {
  periodLabel, presetPeriod, recordsTimeRange, selectPeriodRecords,
  type PeriodSelection,
} from '../domain/period';
import { buildAssistantSummary } from '../domain/assistant';
import { codeAlerts, motorTrend } from '../domain/surveillance';
import {
  applyAnalysisFloor, fetchForecast, loadAnalysisFloor, loadThresholds, shouldRefreshForecast,
  regulationSummary, saveAnalysisFloor, saveThresholds, thresholdsDifferFromFrozenBase,
  type AnalysisFloor, type Forecast,
} from '../domain/regulation';
import { buildDataOverview } from '../domain/overview';
import {
  buildDecisionJournalFromProgramme, resolveDecisionJournal,
  type DecisionJournal,
} from '../domain/decision-journal';
import type { DailyProgramme } from '../domain/regulation';
import { AccueilTab } from './tabs/AccueilTab';
import { DirectTab } from './tabs/DirectTab';
import { HistoriqueTab } from './tabs/HistoriqueTab';
import { AnalysesTab } from './tabs/AnalysesTab';
import { DonneesTab } from './tabs/DonneesTab';
import { DiagnosticTab } from './tabs/DiagnosticTab';
import { GraphiquesTab } from './tabs/GraphiquesTab';
import { checkForUpdate, type UpdateCheckResult } from '../domain/update';
import {
  isNative, nativeAppInfo, nativeDownloadAndInstall, nativeHistoryService,
} from './native-services';

const BUSY: Record<SessionSnapshot['status'], boolean> = {
  idle: false, 'acquiring-lock': true, selecting: true, connecting: true,
  discovering: true, 'enabling-notifications': true, connected: false,
  degraded: false, retrying: true, disconnecting: true, error: false,
};
// Navigation 4 onglets (demande Alexis 15/12/2026) : Accueil fusionne
// Direct + Diagnostic (replié), Historique fusionne Données,
// Graphiques plein onglet. Aucun bloc supprimé : inventaire dans
// docs/navigation-4-onglets-inventaire.md.
const TABS = [
  { id: 'accueil', label: 'Accueil' },
  { id: 'graphiques', label: 'Graphiques' },
  { id: 'analyses', label: 'Analyses' },
  { id: 'historique', label: 'Historique et Données' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export function App(): React.JSX.Element {
  const session = useMemo(() => (Capacitor.isNativePlatform()
    ? new VmiBleSession({ bluetooth: new NativeBluetooth(), locks: nativeLocks })
    : new VmiBleSession()), []);
  const [snap, setSnap] = useState<SessionSnapshot>(() => session.snapshot());
  const [tab, setTab] = useState<TabId>('accueil');
  const [period, setPeriod] = useState<PeriodId>('30j');
  const [selection, setSelection] = useState<PeriodSelection>(() => presetPeriod('30j'));
  const [imported, setImported] = useState<VmiRecord[]>([]);
  const [archives, setArchives] = useState<Omit<SourceArchive, 'base64'>[]>([]);
  const [archivesOk, setArchivesOk] = useState(false);
  const [archivesLoaded, setArchivesLoaded] = useState(false);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [dataMessage, setDataMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [dataOperation, setDataOperation] = useState<DataOperation | null>(null);
  const dataOperationLock = useRef(new DataOperationLock());
  const [lastBackupExportAt, setLastBackupExportAt] =
    useState<number | null>(() => loadLastBackupExportAt());
  const [analysisFloor, setAnalysisFloor] = useState<AnalysisFloor>(() => loadAnalysisFloor());
  const [decisionJournal, setDecisionJournal] =
    useState<DecisionJournal>({ executions: [], lines: [] });
  // null = chargement, true = relu, false = illisible/non enregistré
  // (mode dégradé visible, jamais un faux « enregistré »).
  const [journalOk, setJournalOk] = useState<boolean | null>(null);
  const [journalDiscarded, setJournalDiscarded] = useState(0);
  const journaledExecutionRef = useRef<string | null>(null);
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const [forecastTried, setForecastTried] = useState(false);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [importedLoadOk, setImportedLoadOk] = useState(true);
  // Source canonique des seuils pour toute la session : Analyses les
  // modifie ici, Graphiques, rapport et sauvegarde lisent cet état,
  // jamais une relecture du stockage local qui pourrait diverger.
  const [thresholds, setThresholds] = useState(() => loadThresholds());
  const applyThresholds = useCallback((next: typeof thresholds): boolean => {
    const saved = saveThresholds(next);
    setThresholds(next);
    return saved;
  }, []);
  const [appInfo, setAppInfo] = useState<{ versionCode: number; versionName: string } | null>(null);
  // Journal des décisions : l'annonce affichée dans Analyses est
  // journalisée une fois par contenu de programme (executionId par
  // contenu, recalcul chaque minute dédupliqué). Échec de stockage :
  // programme toujours affiché, mode dégradé visible, nouvel essai
  // au prochain recalcul, rien d'écrasé.
  const onProgrammeJournal = useCallback((
    programme: DailyProgramme, seasonCode: number | null,
  ): void => {
    const built = buildDecisionJournalFromProgramme(programme, {
      computedAtMs: Date.now(),
      forecastFetchedAtMs: forecast?.fetchedAt ?? null,
      thresholds,
      appVersion: __APP_VERSION__,
      appBuild: appInfo?.versionCode ?? null,
      seasonCode,
      stock: {
        valueGm3: null, percentile: null, ageMs: null, classe: 'inconnu',
        unavailableReason: 'stock lent en observation, non branché au journal',
      },
    });
    const executionId = built.executions[0]?.executionId ?? null;
    if (executionId === null || executionId === journaledExecutionRef.current) return;
    void appendDecisionJournal(built).then((result) => {
      if (result.ok) {
        journaledExecutionRef.current = executionId;
        setDecisionJournal(result.journal);
        setJournalOk(true);
        setJournalDiscarded(result.discarded);
      } else {
        setJournalOk(false);
      }
    });
  }, [forecast, thresholds, appInfo]);
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null);
  const [updateBusy, setUpdateBusy] = useState<string | null>(null);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const updateCheckInProgress = useRef(false);
  const updateInstallInProgress = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const backupRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef(new Map<TabId, HTMLButtonElement>());
  useEffect(() => {
    tabRefs.current.get(tab)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);
  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    const index = TABS.findIndex((t) => t.id === tab);
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    const id = TABS[next]!.id;
    setTab(id);
    tabRefs.current.get(id)?.focus();
  };

  useEffect(() => session.subscribe(setSnap), [session]);
  // Météo Open-Meteo à l'ouverture puis au retour au premier plan si
  // la prévision a plus de 3 h (suites audit 02/01/2027) : seules les
  // coordonnées de la commune sortent du téléphone. Sans réseau, le
  // programme journalier retombe sur l'historique seul, dit dans l'UI ;
  // un échec ne remplace jamais une prévision déjà récupérée.
  const forecastRef = useRef<Forecast | null>(null);
  const forecastAttemptRef = useRef<number | null>(null);
  const forecastInFlightRef = useRef(false);
  useEffect(() => {
    const refresh = (): void => {
      if (document.visibilityState !== 'visible' || forecastInFlightRef.current) return;
      if (!shouldRefreshForecast(
        forecastRef.current?.fetchedAt ?? null, forecastAttemptRef.current, Date.now())) return;
      forecastInFlightRef.current = true;
      forecastAttemptRef.current = Date.now();
      void fetchForecast().then((result) => {
        if (result !== null) { forecastRef.current = result; setForecast(result); }
        setForecastTried(true);
      }).finally(() => { forecastInFlightRef.current = false; });
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  useEffect(() => {
    void loadImportedRecords().then((loaded) => {
      setImported(loaded.records); setImportedLoadOk(loaded.ok); setDataLoaded(true);
      if (!loaded.ok) {
        setDataMessage('Lecture des relevés importés impossible ou entrées invalides : '
          + 'import et restauration bloqués pour ne pas écraser les données existantes. '
          + 'Redémarre l’application ; si le message persiste, exporte la sauvegarde de l’historique BLE (imports signalés manquants) avant tout effacement.');
      }
    });
    void loadDecisionJournal().then((loaded) => {
      setDecisionJournal(loaded.journal);
      setJournalOk(loaded.ok);
      setJournalDiscarded(loaded.discarded);
    });
    void listArchives().then((inv) => { setArchives(inv.archives); setArchivesOk(inv.ok); setArchivesLoaded(true); if (!inv.ok) setDataMessage('Lecture de l’inventaire des archives impossible : sauvegarde complète bloquée pour ne pas omettre les fichiers sources. Redémarre l’application.'); });
  }, []);

  const lastUpdateCheckAtRef = useRef(0);
  const runUpdateCheck = useCallback(async (): Promise<void> => {
    if (updateCheckInProgress.current) return;
    updateCheckInProgress.current = true;
    try {
    lastUpdateCheckAtRef.current = Date.now();
    const info = appInfo ?? await nativeAppInfo();
    if (!info) {
      // Échec visible dans Diagnostic, pas un « vérification… » éternel.
      if (isNative()) {
        setUpdate({
          status: 'unknown', currentVersionCode: 0,
          reason: 'invalid-current-version', httpStatus: null,
        });
      }
      return;
    }
    setAppInfo(info);
    setUpdate(await checkForUpdate(info.versionCode));
    } finally {
      updateCheckInProgress.current = false;
    }
  }, [appInfo]);

  // Vérification au démarrage puis à chaque retour au premier plan
  // (bornée à une par minute) : une version publiée pendant que l'app
  // restait ouverte doit être proposée sans redémarrage complet
  // (cas réel 14/12/2026, build 116 jamais proposé). L'échec réseau
  // reste sans bandeau, mais explicite dans Diagnostic.
  useEffect(() => {
    void runUpdateCheck();
    const recheck = (): void => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastUpdateCheckAtRef.current < 60_000) return;
      void runUpdateCheck();
    };
    document.addEventListener('visibilitychange', recheck);
    window.addEventListener('focus', recheck);
    return () => {
      document.removeEventListener('visibilitychange', recheck);
      window.removeEventListener('focus', recheck);
    };
  }, [runUpdateCheck]);

  // Service de premier plan Android pendant le transfert historique :
  // sans lui, Android bride l'app en arrière-plan et crée des lacunes.
  const downloading = snap.history.status === 'downloading';
  useEffect(() => {
    if (!downloading) return undefined;
    void nativeHistoryService(true);
    return () => { void nativeHistoryService(false); };
  }, [downloading]);

  // Historique à part (décision Alexis 15/12/2026) : la connexion
  // sert uniquement aux mesures directes et au verdict. Le transfert
  // historique est manuel, dans Historique et Données, car son flood
  // résiduel occupe le canal commande et met les mesures en pause.

  const runDataOperation = useCallback(async (
    label: string, operation: () => Promise<void>,
    options: { allowImportedLoadFailure?: boolean } = {},
  ): Promise<void> => {
    if (!dataLoaded) {
      setDataMessage(`${label} bloqué : chargement initial des données locales non terminé.`);
      return;
    }
    if (!importedLoadOk && !options.allowImportedLoadFailure) {
      setDataMessage(`${label} bloqué : la lecture initiale des relevés importés a échoué, `
        + 'continuer risquerait d’écraser les données existantes.');
      return;
    }
    if (snap.history.status === 'downloading') {
      setDataMessage(`${label} bloqué pendant le transfert d’historique.`);
      return;
    }
    const acquired = dataOperationLock.current.tryAcquire(label);
    if (!acquired) {
      setDataMessage(`${label} bloqué : ${dataOperationLock.current.active?.label ?? 'une opération'} `
        + 'est déjà en cours.');
      return;
    }
    setDataOperation(acquired);
    try { await operation(); } finally {
      dataOperationLock.current.release(acquired);
      setDataOperation(null);
    }
  }, [dataLoaded, importedLoadOk, snap.history.status]);

  const installUpdate = useCallback(async (): Promise<void> => {
    if (update?.status !== 'available' || updateInstallInProgress.current) return;
    updateInstallInProgress.current = true;
    setUpdateInstalling(true);
    setUpdateBusy('Téléchargement de la mise à jour… 0 %');
    try {
      await nativeDownloadAndInstall(update.latest.downloadUrl, update.latest.versionCode, (percent) => {
        setUpdateBusy(`Téléchargement de la mise à jour… ${percent} %`);
      });
      setUpdateBusy('Installeur Android fermé : si tu as annulé, tu peux relancer la mise à jour.');
    } catch (error) {
      setUpdateBusy(error instanceof Error ? error.message : String(error));
    } finally {
      updateInstallInProgress.current = false;
      setUpdateInstalling(false);
    }
  }, [update]);

  const connected = snap.status === 'connected' || snap.status === 'degraded';
  const busy = BUSY[snap.status];
  const history = snap.history;
  const storedRows = history.store.rows;
  // Isolation transfert/analyses (audit Claude 17/12) : le snapshot BLE
  // copie les lignes à chaque émission. Sans stabilisation, React
  // recalculait toute la chaîne d'analyse pendant le flood. On garde
  // donc la dernière référence utile hors transfert, et on ne la
  // remplace que si le contenu change réellement.
  // [] des deux côtés : useRef évalue son argument à chaque rendu,
  // snapshotAnalysisRows(storedRows) recopierait donc les lignes même
  // pendant un transfert. Hors transfert, le bloc ci-dessous remplit
  // les deux refs avant la lecture de analysisRows.
  const analysisRowsRef = useRef<typeof storedRows>([]);
  const analysisSignatureRef = useRef<ReturnType<typeof snapshotAnalysisRows>>([]);
  if (canRefreshAnalysisRows(
    history.status, history.receivedRows, history.storageState)
    && analysisRowsChanged(analysisSignatureRef.current, storedRows)) {
    analysisRowsRef.current = storedRows;
    analysisSignatureRef.current = snapshotAnalysisRows(storedRows);
  }
  const analysisRows = analysisRowsRef.current;

  const allRecords = useMemo(() => {
    const ble = analysisRows
      .map((row) => recordFromLine(row.line, 'ble'))
      .filter((r): r is VmiRecord => r !== null);
    const merged = mergeRecords(reconstructClock([...ble, ...imported]));
    return {
      ...merged,
      eligible: merged.records.filter((r) => isEligible(r)),
      falseClock: falseClockExcluded(merged.records),
    };
  }, [analysisRows, imported]);

  // Confirmation a posteriori du journal : dès que des relevés
  // éligibles sont là (ouverture, téléchargement historique, import),
  // les lignes dont la fenêtre ±30 min est fermée sont résolues
  // (confirme/non_confirme/absent, absent réparable par un
  // téléchargement ultérieur). Pure et idempotente : sans changement,
  // aucune écriture ; échec de stockage = mode dégradé visible,
  // nouvel essai au prochain changement de relevés, rien écrasé.
  const journalResolveRef = useRef<string | null>(null);
  useEffect(() => {
    if (journalOk !== true) return;
    const resolved = resolveDecisionJournal(
      decisionJournal, allRecords.eligible, Date.now());
    if (resolved === decisionJournal) return;
    const signature = resolved.lines
      .map((l) => `${l.lineId}:${l.outcome}`).join('|');
    if (signature === journalResolveRef.current) return;
    journalResolveRef.current = signature;
    void appendDecisionJournal(resolved).then((result) => {
      if (result.ok) {
        setDecisionJournal(result.journal);
        setJournalDiscarded(result.discarded);
      } else {
        journalResolveRef.current = null;
        setJournalOk(false);
      }
    });
  }, [decisionJournal, allRecords, journalOk]);

  // Plancher d'analyse réversible : relevés mal datés avant la date
  // choisie exclus des analyses (jamais du stockage ni des archives).
  const floored = useMemo(
    () => applyAnalysisFloor(allRecords.eligible, analysisFloor),
    [allRecords, analysisFloor]);
  const periodRows = useMemo(
    () => prepareRows(selectPeriodRecords(floored.kept, selection)),
    [floored, selection]);
  const availableRange = useMemo(
    () => recordsTimeRange(allRecords.eligible), [allRecords]);

  const periodAnalysis = useMemo(() => (tab === 'accueil' || tab === 'analyses' || tab === 'historique' ? analyzePeriods(periodRows.rows) : analyzePeriods([])), [periodRows, tab]);
  const weekly = useMemo(
    () => (tab === 'accueil' || tab === 'analyses' || tab === 'historique'
      ? weeklyDiagnostic(prepareRows(floored.kept).rows)
      : weeklyDiagnostic([])), [floored, tab]);
  const energy = useMemo(() => estimateFanEnergy(tab === 'analyses' ? periodRows.rows : []), [periodRows, tab]);
  const daily = useMemo(() => (tab === 'accueil' ? dailyMedians(periodRows.rows) : []), [periodRows, tab]);
  const hourly = useMemo(() => (tab === 'analyses' || tab === 'accueil' ? hourlyProfile(periodRows.rows) : []), [periodRows, tab]);
  const rapids = useMemo(() => (tab === 'analyses' ? rapidChanges(periodRows.rows) : []), [periodRows, tab]);
  const drying = useMemo(() => (tab === 'analyses' ? dryingHours(periodRows.rows) : undefined), [periodRows, tab]);
  const alerts = useMemo(() => codeAlerts(allRecords.eligible), [allRecords]);
  const motor = useMemo(() => (tab === 'analyses' ? motorTrend(periodRows.rows) : null), [periodRows, tab]);
  const regulation = useMemo(() => (tab === 'analyses' ? regulationSummary(periodRows.rows) : null), [periodRows, tab]);
  const recentRows = useMemo(
    () => (tab === 'analyses' ? prepareRows(floored.kept).rows : []), [floored, tab]);
  const assistant = useMemo(() => buildAssistantSummary({
    period: periodAnalysis, quality: periodRows.quality, weekly,
    records: allRecords.eligible,
  }), [periodAnalysis, periodRows, weekly, allRecords]);
  const overview = useMemo(() => (tab === 'historique' ? buildDataOverview({
    records: allRecords.eligible,
    quality: prepareRows(allRecords.eligible).quality,
    archiveCount: archives.length,
    conflicts: allRecords.conflicts,
    duplicates: allRecords.duplicates,
  }) : undefined), [allRecords, archives, tab]);

  const onImport = useCallback(async (file: File): Promise<void> => {
    await runDataOperation('Import', async () => {
      setDataMessage(null);
      try {
        const isCsv = /\.csv$/i.test(file.name);
        const isXlsx = /\.xlsx$/i.test(file.name);
        if (!isCsv && !isXlsx) throw new Error('Format non pris en charge : CSV ou XLSX VMI+ uniquement.');
        if (isCsv && file.size > IMPORT_LIMITS.csvBytes) throw new Error('CSV refusé : plus de 5 Mio.');
        if (isXlsx && file.size > IMPORT_LIMITS.xlsxBytes) throw new Error('XLSX refusé : plus de 10 Mio.');
        const buffer = await file.arrayBuffer();
        const sha = await sha256Hex(buffer);
        const archived = await saveArchiveChecked({
          sha256: sha, fileName: file.name, importedAt: Date.now(),
          size: file.size, base64: bufferToBase64(buffer),
        });
        if (archived === 'conflict') {
          throw new Error('Archive source en conflit : un contenu différent existe déjà '
            + 'sous la même empreinte SHA-256 ; import interrompu, archive locale conservée.');
        }
        if (archived === 'failed') {
          throw new Error('Archive source non enregistrée (stockage local indisponible ou plein) : '
            + 'import interrompu pour ne pas perdre l’original.');
        }
        const report = await importFile(file);
        const next = dedupeRecords([...imported, ...report.records]).records;
        setImported(next);
        if (!await saveImportedRecords(next)) {
          setDataMessage('Attention : relevés importés affichés mais NON enregistrés localement '
            + '(stockage indisponible ou plein) — ils disparaîtront au redémarrage.');
        }
        { const inv = await listArchives(); setArchives(inv.archives); setArchivesOk(inv.ok); setArchivesLoaded(true); }
        setImportReport(report);
      } catch (error) {
        setDataMessage(error instanceof Error ? error.message : String(error));
      }
    });
  }, [imported, runDataOperation]);

  const onRestore = useCallback(async (file: File): Promise<void> => {
    await runDataOperation('Restauration', async () => {
      try {
        if (file.size > BACKUP_MAX_FILE_BYTES) {
          throw new Error(`Sauvegarde refusée avant lecture : ${file.size} octets, `
            + `au-delà de la limite de ${BACKUP_MAX_FILE_BYTES / (1024 * 1024)} Mio.`);
        }
        const restored = parseBackup(await file.text());

        // Vérification complète des archives avant toute écriture :
        // base64 déjà validé par parseBackup, taille décodée et SHA-256
        // recalculés ici, conflit avec l'existant détecté sans écraser.
        const verifiedArchives: SourceArchive[] = [];
        let archiveVerificationRejected = 0;
        let archiveConflicts = 0;
        let archivesAlreadyPresent = 0;
        for (const archive of restored.sourceArchives) {
          let buffer: ArrayBuffer;
          try { buffer = base64ToBuffer(archive.base64); } catch {
            archiveVerificationRejected++;
            continue;
          }
          const actualSha = await sha256Hex(buffer);
          if (!/^[0-9a-f]{64}$/i.test(archive.sha256)
            || actualSha.toLowerCase() !== archive.sha256.toLowerCase()
            || buffer.byteLength !== archive.size) {
            archiveVerificationRejected++;
            continue;
          }
          const existing = await getArchive(archive.sha256);
          if (existing && (existing.base64 !== archive.base64
            || existing.size !== archive.size)) {
            archiveConflicts++;
            continue;
          }
          if (existing) archivesAlreadyPresent++;
          else verifiedArchives.push(archive);
        }

        const restoreSettings = restored.settings !== null && window.confirm(
          'Cette sauvegarde contient des réglages : seuils, plancher d’analyse '
          + 'et journal de décalage d’horloge.\n\n'
          + (thresholdsDifferFromFrozenBase(restored.settings.thresholds) ? 'Attention : ces seuils s’écartent de la base gelée, risque pendant l’observation.\n\n' : '')
          + 'Restaurer aussi ces réglages et remplacer les réglages actuels ?\n\n'
          + 'Annuler restaure les données mais conserve les réglages actuels.');

        let archivesRestored = 0;
        let archiveSaveFailures = 0;
        for (const archive of verifiedArchives) {
          const result = await saveArchiveChecked(archive);
          if (result === 'saved') archivesRestored++;
          else if (result === 'already-present') archivesAlreadyPresent++;
          else if (result === 'conflict') archiveConflicts++;
          else archiveSaveFailures++;
        }
        if (archivesRestored > 0) { const inv = await listArchives(); setArchives(inv.archives); setArchivesOk(inv.ok); setArchivesLoaded(true); }

        let importedSaved = true;
        if (restored.importedRecords.length > 0) {
          const next = dedupeRecords(
            [...imported, ...restored.importedRecords]).records;
          setImported(next);
          importedSaved = await saveImportedRecords(next);
        }

        const historyRestore = restored.historyRows.length
          ? await session.restoreHistoryLines(restored.historyRows, restored.historyHeader)
          : { added: 0, saved: true, rejected: 0 };

        // Journal des décisions : fusionné, jamais remplacé, une
        // ligne locale confirmée ne redescend jamais en attente.
        let journalMessage = '';
        if (restored.decisionJournal.executions.length > 0
          || restored.decisionJournal.lines.length > 0) {
          const mergedJournal = await appendDecisionJournal(
            restored.decisionJournal);
          if (mergedJournal.ok) {
            setDecisionJournal(mergedJournal.journal);
            setJournalOk(true);
            journalMessage = ` Journal des décisions fusionné : `
              + `${restored.decisionJournal.lines.length} ligne(s) de la `
              + `sauvegarde, ${mergedJournal.journal.lines.length} ligne(s) `
              + `au total après fusion, `
              + `${restored.report.rejected.decisionJournal} entrée(s) `
              + 'invalide(s) écartée(s) et comptée(s).';
          } else {
            setJournalOk(false);
            journalMessage = ' Journal des décisions NON fusionné : '
              + 'stockage local illisible ou plein, journal local '
              + 'conservé tel quel, rien écrasé.';
          }
        } else if (restored.report.rejected.decisionJournal > 0) {
          journalMessage = ` Journal des décisions : `
            + `${restored.report.rejected.decisionJournal} entrée(s) `
            + 'invalide(s) écartée(s) et comptée(s), aucune ligne retenue.';
        }

        let settingsMessage = restored.settings === null
          ? ' Réglages non restaurés : absents ou invalides dans cette sauvegarde, réglages actuels conservés.'
          : ' Réglages non restaurés : confirmation refusée, réglages actuels conservés.';
        if (restored.settings !== null && restoreSettings) {
          const thresholdsSaved = saveThresholds(restored.settings.thresholds);
          setThresholds(restored.settings.thresholds);
          const floorSaved = saveAnalysisFloor(restored.settings.analysisFloor);
          setAnalysisFloor(restored.settings.analysisFloor);
          const clockSaved = await session.mergeRestoredClockJournal(
            restored.settings.clockJournal);
          const notDurable = [
            ...(thresholdsSaved ? [] : ['seuils']),
            ...(floorSaved ? [] : ['plancher d’analyse']),
            ...(clockSaved ? [] : ['journal d’horloge']),
          ];
          settingsMessage = ' Réglages restaurés après confirmation : seuils et plancher '
            + 'd’analyse remplacés pour cette session, journal d’horloge fusionné'
            + (notDurable.length
              ? `, mais NON enregistré(s) durablement : ${notDurable.join(', ')} `
                + '(stockage local indisponible ou plein ; au redémarrage, '
                + 'les anciens réglages reviendront).'
              : ' et enregistrés durablement.');
        }

        const rejected = restored.report.rejected;
        const rejectedTotal = rejected.importedRecords + rejected.historyRows
          + rejected.sourceArchives + rejected.settings
          + rejected.decisionJournal
          + archiveVerificationRejected + historyRestore.rejected;
        const sections = [...restored.report.sectionsNotRestored];
        if (historyRestore.refused) sections.push('historique BLE');
        if (!importedSaved) sections.push('enregistrement durable des relevés importés');
        if (!historyRestore.saved && !historyRestore.refused) {
          sections.push('enregistrement durable de l’historique BLE');
        }
        setDataMessage(`Restauration ${restored.origin} : `
          + `${restored.importedRecords.length} relevé(s) importé(s) retenu(s), `
          + `${historyRestore.added} ligne(s) d’historique ajoutée(s), `
          + `${archivesRestored} archive(s) source restaurée(s), `
          + `${archivesAlreadyPresent} déjà présente(s). `
          + `Écartés : ${rejectedTotal} entrée(s) au total `
          + `(relevés ${rejected.importedRecords}, historique `
          + `${rejected.historyRows + historyRestore.rejected}, archives `
          + `${rejected.sourceArchives + archiveVerificationRejected}, réglages ${rejected.settings}) ; `
          + `conflits d’archive refusés ${archiveConflicts}, échecs d’écriture archive ${archiveSaveFailures}. `
          + `Doublons exacts écartés : relevés ${restored.report.duplicates.importedRecords}, `
          + `historique ${restored.report.duplicates.historyRows}.`
          + (restored.report.manifestDiscrepancies.length
            ? ` Écarts au manifeste : ${restored.report.manifestDiscrepancies.join(' ; ')}.`
            : ' Manifeste concordant pour les compteurs déclarés.')
          + (sections.length
            ? ` Sections non restaurées ou non enregistrées durablement : ${[...new Set(sections)].join(', ')}.`
            : '')
          + settingsMessage + journalMessage
          + (restored.excluded.length
            ? ` Non inclus dans cette sauvegarde : ${restored.excluded.join(' ')}` : ''));
      } catch (error) {
        setDataMessage(error instanceof Error ? error.message : String(error));
      }
    });
  }, [imported, runDataOperation, session]);

  const onBackupExport = useCallback(async (action: ExportAction): Promise<void> => {
    await runDataOperation('Export de sauvegarde', async () => {
      try {
        const gate = backupExportGate(archivesLoaded, archivesOk);
        if (gate === 'chargement') throw new Error('Export de sauvegarde bloqué : inventaire des archives en cours de chargement, réessaie dans un instant.');
        if (gate === 'illisible') throw new Error('Export de sauvegarde bloqué : inventaire des archives illisible, une sauvegarde complète ne peut pas être garantie. Redémarre l’application.');
        const fullArchives: SourceArchive[] = [];
        const missing: string[] = [];
        for (const archive of archives) {
          const full = await getArchive(archive.sha256);
          if (full) fullArchives.push(full);
          else missing.push(archive.fileName);
        }
        if (missing.length > 0) {
          throw new Error(`Export de sauvegarde interrompu : ${missing.length} archive(s) `
            + `attendue(s) illisible(s) ou introuvable(s) (${missing.join(', ')}). `
            + 'Aucune sauvegarde incomplète n’a été produite.');
        }
        const clockJournal = await loadClockJournalStrict();
        if (!clockJournal.ok) {
          throw new Error('Export de sauvegarde interrompu : journal d’horloge '
            + 'illisible ou corrompu, une sauvegarde complète ne peut pas être '
            + 'garantie. Aucune sauvegarde incomplète n’a été produite.');
        }
        const journalLoaded = await loadDecisionJournal();
        if (!journalLoaded.ok) {
          throw new Error('Export de sauvegarde interrompu : journal des '
            + 'décisions illisible, une sauvegarde complète ne peut pas '
            + 'être garantie. Aucune sauvegarde incomplète n’a été produite.');
        }
        setDecisionJournal(journalLoaded.journal);
        setJournalOk(true);
        setJournalDiscarded(journalLoaded.discarded);
        const backup = makeBackup(
          imported, storedRows, history.store.header, fullArchives, {
            thresholds,
            analysisFloor,
            clockJournal: clockJournal.entries,
          }, importedLoadOk ? [] : [importedLoadExclusion(imported.length)],
          journalLoaded.journal);
        const json = JSON.stringify(backup, null, 2);
        const bytes = new TextEncoder().encode(json).length;
        const mib = (bytes / (1024 * 1024)).toFixed(1).replace('.', ',');
        if (isNative() && bytes > BACKUP_MAX_JSON_BYTES) {
          throw new Error(`Export de sauvegarde interrompu : JSON de ${mib} Mio, `
            + 'au-delà du budget partageable de 30 Mio malgré l’exclusion des archives. '
            + 'Exporte aussi le CSV brut et réduis l’historique local avant de réessayer.');
        }
        const summary = `Sauvegarde v7 prête : ${mib} Mio, `
          + `${backup.contents.importedRecords} relevé(s) importé(s), `
          + `${backup.contents.historyLines} ligne(s) d’historique, `
          + `${backup.contents.sourceArchives} archive(s) incluse(s), `
          + `${backup.contents.sourceArchivesExcluded} archive(s) exclue(s) `
          + `(${(backup.contents.sourceArchivesExcludedBytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mio d’originaux), `
          + 'réglages inclus, '
          + `${backup.contents.decisionJournalLines} ligne(s) de journal `
          + 'des décisions incluse(s).'
          + (journalLoaded.discarded > 0
            ? `\n\nAttention : ${journalLoaded.discarded} entrée(s) `
              + 'invalide(s) du journal des décisions écartée(s) à la '
              + 'relecture, non incluses dans cette sauvegarde.'
            : '')
          + (clockJournal.invalidOriginalKept
            ? '\n\nAttention : un ancien journal d’horloge invalide, réparé, '
              + 'est conservé tel quel dans le stockage local du téléphone '
              + 'mais n’est pas inclus dans cette sauvegarde ; seules ses '
              + 'entrées valides, dans le journal actif, y figurent.'
            : '')
          + (backup.contents.excluded.length
            ? `\n\nExclusions : ${backup.contents.excluded.join(' ')}` : '')
          + '\n\n' + (action === 'save' && isNative() ? 'Choisir où enregistrer ?' : action === 'share' && isNative() ? 'Ouvrir le partage ?' : 'Télécharger ?');
        if (!window.confirm(summary)) {
          setDataMessage(`Export de sauvegarde annulé avant lancement : taille préparée ${mib} Mio.`);
          return;
        }
        const result = await exportFile(
          `vmi3-sauvegarde-${new Date().toISOString().slice(0, 10)}.json`,
          json, 'application/json;charset=utf-8', action);
        if (result === false || result === 'cancelled') {
          setDataMessage(result === 'cancelled'
            ? `Enregistrement de la sauvegarde annulé : taille préparée ${mib} Mio, rien n’a été enregistré.`
            : `Export de sauvegarde non lancé : taille préparée ${mib} Mio.`);
          return;
        }
        const at = Date.now();
        saveLastBackupExportAt(at);
        setLastBackupExportAt(at);
        setDataMessage(`${result === 'saved' ? 'Sauvegarde enregistrée' : result === 'shared' ? 'Partage de la sauvegarde lancé' : 'Sauvegarde téléchargée'} : ${mib} Mio, `
          + `${backup.contents.importedRecords} relevé(s) importé(s), `
          + `${backup.contents.historyLines} ligne(s) d’historique, `
          + `${backup.contents.sourceArchives} archive(s) incluse(s), `
          + `${backup.contents.sourceArchivesExcluded} archive(s) exclue(s) `
          + `(${(backup.contents.sourceArchivesExcludedBytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mio d’originaux), `
          + 'réglages et journal des décisions inclus. Vérifie que le fichier est bien conservé hors du téléphone.');
      } catch (error) {
        setDataMessage(error instanceof Error ? error.message : String(error));
      }
    }, { allowImportedLoadFailure: true });
  }, [analysisFloor, archives, archivesLoaded, archivesOk, history.store.header, imported, importedLoadOk, runDataOperation, storedRows, thresholds]);

  const onEraseHistory = useCallback(async (): Promise<void> => {
    await runDataOperation('Effacement de l’historique BLE', async () => {
      const ok = await session.clearHistory();
      setDataMessage(ok
        ? 'Historique BLE local effacé.'
        : 'Effacement refusé ou incomplet : voir le message de stockage, les lignes sont conservées.');
    });
  }, [runDataOperation, session]);

  const onEraseImports = useCallback(async (): Promise<void> => {
    await runDataOperation('Effacement des imports', async () => {
      const previous = imported;
      setImported([]);
      if (!await saveImportedRecords([])) {
        setImported(previous);
        setDataMessage('Effacement non enregistré localement : imports restaurés à l’écran '
          + 'pour ne pas afficher un effacement fantôme.');
      } else {
        setDataMessage('Relevés importés effacés ; archives sources conservées.');
      }
    });
  }, [imported, runDataOperation]);

  const copyDiagnostic = async (): Promise<void> => {
    try {
      const info = appInfo ?? await nativeAppInfo();
      if (info) setAppInfo(info);
      await navigator.clipboard.writeText(
        formatDiagnostic(snap, new Date(), __APP_VERSION__, info?.versionCode ?? null));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* journal visible ci-dessous */ }
  };

  const { room, probes } = snap.data;
  // Conditions/réglages partagés Accueil + Direct déconnecté : live si
  // connecté, sinon plus récent entre dernière session et historique.
  const preparedEligible = useMemo(
    () => prepareRows(allRecords.eligible).rows, [allRecords]);
  const conditions = useMemo(() => latestConditions(preparedEligible, {
    connected, at: snap.data.updatedAt,
    roomTemp: room?.temperature ?? null, roomRh: room?.humidity ?? null,
    incomingTemp: probes?.second.reading?.temperature ?? null,
    incomingRh: probes?.second.reading?.humidity ?? null,
  }), [preparedEligible, connected, snap.data.updatedAt, room, probes]);
  const settings = useMemo(() => latestSettings(allRecords.eligible, {
    connected, at: snap.data.stateAt, state: snap.data.state,
  }), [allRecords, connected, snap.data.stateAt, snap.data.state]);
  const dataLoading = !dataLoaded || history.storageState === 'loading';
  const livePsychro = psychroPair(
    room?.temperature ?? null, room?.humidity ?? null,
    probes?.second.reading?.temperature ?? null, probes?.second.reading?.humidity ?? null);

  return (
    <main className="app">
      <header>
        <h1>VMI3</h1>
        <p className="subtitle">VMI Purevent — accueil, graphiques, analyses, historique</p>
      </header>

      <section className={`status status-${snap.status}`} aria-live="polite">
        <span className="dot" aria-hidden="true" />
        <div>
          <strong>{STATUS_LABELS[snap.status]}</strong>
          {snap.deviceName && <div className="muted">{snap.deviceName}</div>}
          {snap.statusDetail && (busy || connected) && <div className="muted">{snap.statusDetail}</div>}
          {snap.degradedReasons.map((r) => <div key={r} className="warning">{r}</div>)}
          {snap.lastError && snap.status === 'error' && <div className="error">{snap.lastError}</div>}
          {/* Actions de connexion dans la bannière, visibles dès
              l'ouverture quel que soit l'onglet (demande Alexis
              15/12/2026 : le bouton était tout en bas de l'Accueil). */}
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
              <button type="button" className="primary" disabled={updateInstalling} onClick={() => void installUpdate()}>
                {updateInstalling ? 'Téléchargement en cours…' : 'Télécharger et installer'}
              </button>
            </div>
          </div>
        </section>
      )}

      <div className="tabs" role="tablist" aria-label="Sections">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`tab-${t.id}`}
            aria-selected={tab === t.id} aria-controls="panel-main"
            tabIndex={tab === t.id ? 0 : -1}
            ref={(node) => {
              if (node) tabRefs.current.set(t.id, node);
              else tabRefs.current.delete(t.id);
            }}
            className={tab === t.id ? 'tab active' : 'tab'}
            onClick={() => setTab(t.id)} onKeyDown={onTabKeyDown}>
            {t.label}
          </button>
        ))}
      </div>

      {history.status === 'downloading' && (
        <section className="status">
          <div>
            <strong>Téléchargement de l’historique en cours</strong>
            <div className="muted">
              {history.receivedRows} lignes reçues
              {history.announced !== null
                ? ` (tampon VMI annoncé : ${history.announced} emplacements maximum, pas forcément occupés)` : ''}
              {history.gaps > 0 ? ` · ${history.gaps} incident(s) de réception` : ''}
              {' '}· mesures directes en pause pendant le transfert et le flood résiduel ; garde l’application au premier plan, écran allumé.
            </div>
            {history.announced !== null && history.announced > 0 && (
              <progress aria-label="Progression du téléchargement de l’historique"
                value={Math.min(history.receivedRows, history.announced)}
                max={history.announced} style={{ width: '100%' }} />
            )}
          </div>
        </section>
      )}
      {history.status !== 'downloading' && history.message?.includes('lacunaire') && (
        <section className="status" aria-live="polite">
          <div><div className="warning">{history.message}</div></div>
        </section>
      )}

      {history.storageError && (
        <section className="status" aria-live="polite">
          <div>
            <strong>Stockage de l’historique</strong>
            <div className="warning">{history.storageError}</div>
          </div>
        </section>
      )}

      {dataLoading && (
        <p className="muted" aria-live="polite">Chargement des données locales…</p>
      )}
      <div role="tabpanel" id="panel-main" aria-labelledby={`tab-${tab}`}>
      {tab === 'accueil' && (
        <>
          <AccueilTab summary={assistant} hourly={hourly} daily={daily} alerts={alerts}
            conditions={conditions} settings={settings}
            periodText={`${periodLabel(selection)} · ${periodRows.rows.length} relevé(s) dans la période · ${allRecords.eligible.length} relevé(s) exploitable(s) au total`}
            floorExcluded={floored.excludedCount}
            hasData={allRecords.eligible.length > 0} dataLoading={dataLoading}
            onOpenAnalyses={() => setTab('analyses')}
            onGoHistorique={() => setTab('historique')}
 />
          <DirectTab snap={snap} connected={connected} livePsychro={livePsychro} />
          <details className="fold">
            <summary>Diagnostic, journal et mises à jour</summary>
            <DiagnosticTab snap={snap} copied={copied} copyDiagnostic={copyDiagnostic}
              runUpdateCheck={runUpdateCheck} update={update} updateBusy={updateBusy} updateInstalling={updateInstalling}
              installUpdate={installUpdate} appInfo={appInfo}
              eligibleCount={allRecords.eligible.length} alerts={alerts} />
          </details>
        </>
      )}
      {tab === 'graphiques' && (
        <GraphiquesTab period={period} setPeriod={setPeriod}
          selection={selection} onSelectionChange={setSelection}
          availableRange={availableRange} periodRows={periodRows}
          analysisFloor={analysisFloor} floorExcluded={floored.excludedCount}
          thresholds={thresholds} dataLoading={dataLoading} />
      )}
      {tab === 'analyses' && (
        <AnalysesTab period={period} setPeriod={setPeriod}
          selection={selection} onSelectionChange={setSelection}
          availableRange={availableRange} periodRows={periodRows}
          periodAnalysis={periodAnalysis} rapids={rapids} hourly={hourly}
          energy={energy} weekly={weekly} drying={drying} motor={motor}
          regulation={regulation} recentRows={recentRows}
          analysisFloor={analysisFloor} floorExcluded={floored.excludedCount}
          onAnalysisFloorChange={(floor) => {
            const saved = saveAnalysisFloor(floor);
            setAnalysisFloor(floor);
            return saved;
          }}
          forecast={forecast} forecastTried={forecastTried} conditions={conditions}
          onProgrammeJournal={onProgrammeJournal} journalOk={journalOk}
          journalLines={decisionJournal.lines.length}
          connected={connected} thresholds={thresholds}
          onThresholdsChange={applyThresholds} dataLoading={dataLoading}
          liveConditionsAt={snap.data.roomAcceptedAt !== undefined
            && snap.data.incomingAcceptedAt !== undefined
            ? Math.min(snap.data.roomAcceptedAt, snap.data.incomingAcceptedAt)
            : undefined}
          liveSalonAt={snap.data.roomAcceptedAt}
          liveIncomingAt={snap.data.incomingAcceptedAt} />
      )}
      {tab === 'historique' && (
        <>
          <HistoriqueTab session={session} history={history} connected={connected}
            storedRows={storedRows} eligibleCount={allRecords.eligible.length}
            conflicts={allRecords.conflicts} duplicates={allRecords.duplicates}
            falseClock={allRecords.falseClock}
            dataOperationLabel={dataOperation?.label ?? null} />
          <DonneesTab history={history} storedRows={storedRows}
            imported={imported} archives={archives}
            importReport={importReport} dataMessage={dataMessage}
            setDataMessage={setDataMessage} period={period} periodRows={periodRows}
            periodAnalysis={periodAnalysis} weekly={weekly} fileRef={fileRef}
            backupRef={backupRef} onImport={onImport} onRestore={onRestore}
            onBackupExport={onBackupExport} onEraseHistory={onEraseHistory}
            onEraseImports={onEraseImports}
            dataOperationLabel={dataOperation?.label ?? null}
            dataReady={dataLoaded && importedLoadOk
              && history.status !== 'downloading'}
            lastBackupExportAt={lastBackupExportAt}
            backupReady={backupExportAllowed(dataLoaded, history.status === 'downloading')}
            thresholds={thresholds} dataLoading={dataLoading}
            overview={overview} periodSelection={selection}
            decisionJournal={decisionJournal} journalOk={journalOk}
            journalDiscarded={journalDiscarded} />
        </>
      )}
      </div>
    </main>
  );
}

