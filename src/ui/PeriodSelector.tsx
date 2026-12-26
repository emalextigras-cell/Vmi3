/**
 * Sélecteur de période partagé Analyses + Graphiques (même période
 * partout, réglable depuis les deux onglets). Présentationnel :
 * l'état vit dans App.
 */
import { useEffect, useId, useState } from 'react';
import {
  customPeriod, customPeriodFromDateInputs, dateInputValue, PERIOD_IDS,
  periodLabel, presetPeriod, type PeriodId, type PeriodSelection,
} from '../domain/period';

export function PeriodSelector({
  period: _period, setPeriod, selection, onSelectionChange, availableRange,
  rowsCount,
}: {
  period: PeriodId; setPeriod: (p: PeriodId) => void;
  selection: PeriodSelection;
  onSelectionChange: (selection: PeriodSelection) => void;
  availableRange?: { from: number; to: number } | null | undefined;
  rowsCount: number;
}): React.JSX.Element {
  const custom = selection.kind === 'custom' ? selection : null;
  const fromId = useId();
  const toId = useId();
  const customFrom = custom?.from;
  const customTo = custom?.to;
  const [draftFrom, setDraftFrom] = useState('');
  const [draftTo, setDraftTo] = useState('');
  useEffect(() => {
    if (customFrom !== undefined && customTo !== undefined) {
      setDraftFrom(dateInputValue(customFrom));
      setDraftTo(dateInputValue(customTo));
    }
  }, [customFrom, customTo]);

  const emit = (next: PeriodSelection): void => {
    onSelectionChange(next);
    if (next.kind === 'preset') setPeriod(next.id);
  };
  const chooseCustom = (): void => {
    if (custom) return;
    const range = availableRange ?? { from: Date.now(), to: Date.now() };
    emit(customPeriodFromDateInputs(dateInputValue(range.from), dateInputValue(range.to))
      ?? customPeriod(range.from, range.to));
  };
  const onDateChange = (which: 'from' | 'to', value: string): void => {
    const from = which === 'from' ? value : draftFrom;
    const to = which === 'to' ? value : draftTo;
    setDraftFrom(from);
    setDraftTo(to);
    const next = customPeriodFromDateInputs(from, to);
    if (next) emit(next);
  };
  const draftInvalid = custom !== null
    && customPeriodFromDateInputs(draftFrom, draftTo) === null;
  const rangeMin = availableRange
    ? dateInputValue(Math.min(availableRange.from, availableRange.to)) : undefined;
  const rangeMax = availableRange
    ? dateInputValue(Math.max(availableRange.from, availableRange.to)) : undefined;

  return (
    <>
      <fieldset className="actions period-fieldset"><legend className="sr-only">Période</legend>
        {PERIOD_IDS.map((p) => {
          const active = selection.kind === 'preset' && selection.id === p;
          return (
            <button key={p} type="button" className={active ? 'chip active' : 'chip'}
              aria-pressed={active} onClick={() => emit(presetPeriod(p))}>
              {p === 'tout' ? 'Tout' : p}
            </button>
          );
        })}
        <button type="button" className={custom ? 'chip active' : 'chip'}
          aria-pressed={custom !== null} onClick={chooseCustom}>
          Personnalisée
        </button>
      </fieldset>
      {custom && (
        <div className="actions">
          <label htmlFor={fromId}>Du{' '}
            <input id={fromId} type="date" value={draftFrom}
              min={rangeMin} max={rangeMax}
              onChange={(e) => onDateChange('from', e.target.value)} />
          </label>
          <label htmlFor={toId}>au{' '}
            <input id={toId} type="date" value={draftTo}
              min={rangeMin} max={rangeMax}
              onChange={(e) => onDateChange('to', e.target.value)} />
          </label>
        </div>
      )}
      {draftInvalid && (
        <p className="warning" aria-live="polite">
          Choisis une date de début et une date de fin valides : la période
          précédente reste affichée en attendant.
        </p>
      )}
      <p className="muted small" aria-live="polite">
        Période : {periodLabel(selection)} · {rowsCount} relevé(s)
        {custom ? ' (jours entiers inclus)' : ''}.
      </p>
    </>
  );
}
