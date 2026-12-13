import type { RefObject } from 'react';
import type { VmiBleSession } from '../../ble/session';
import type { HistorySnapshot } from '../../ble/types';
import type { PeriodAnalysis, WeeklyDiagnostic } from '../../domain/analysis';
import type { ImportReport } from '../../domain/import';
import type { PreparedRow, QualityReport } from '../../domain/quality';
import type { VmiRecord } from '../../domain/records';
import { aiDiagnostic, analyticCsv, makeBackup, textReport } from '../../domain/reports';
import {
  base64ToBuffer, getArchive, saveImportedRecords, type SourceArchive,
} from '../../domain/storage';
import { download, type PeriodId } from '../common';

export function DonneesTab({
  session, history, storedRows, imported, setImported, archives, importReport,
  dataMessage, setDataMessage, period, periodRows, periodAnalysis, weekly,
  fileRef, backupRef, onImport, onRestore, importing,
}: {
  session: VmiBleSession; history: HistorySnapshot;
  storedRows: HistorySnapshot['store']['rows']; imported: VmiRecord[];
  setImported: (records: VmiRecord[]) => void;
  archives: Omit<SourceArchive, 'base64'>[]; importReport: ImportReport | null;
  dataMessage: string | null; setDataMessage: (m: string | null) => void;
  period: PeriodId; periodRows: { rows: PreparedRow[]; quality: QualityReport };
  periodAnalysis: PeriodAnalysis; weekly: WeeklyDiagnostic;
  fileRef: RefObject<HTMLInputElement | null>;
  backupRef: RefObject<HTMLInputElement | null>;
  onImport: (file: File) => Promise<void>; onRestore: (file: File) => Promise<void>;
  importing: boolean;
}): React.JSX.Element {
  return (
    <section role="tabpanel" aria-label="Données">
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
        <button type="button" className="primary" disabled={importing} onClick={() => fileRef.current?.click()}>
          {importing ? 'Import en cours…' : 'Importer CSV / XLSX'}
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
  );
}
