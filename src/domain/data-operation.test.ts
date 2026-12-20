import { describe, expect, it } from 'vitest';
import { DataOperationLock } from './data-operation';

describe('verrou unique des opérations de données', () => {
  it('refuse une deuxième opération et ne libère que le détenteur', () => {
    const lock = new DataOperationLock();
    const first = lock.tryAcquire('Import');
    expect(first?.label).toBe('Import');
    expect(lock.tryAcquire('Restauration')).toBeNull();
    expect(lock.release({ id: 999, label: 'Autre' })).toBe(false);
    expect(lock.active).toEqual(first);
    expect(lock.release(first!)).toBe(true);
    expect(lock.tryAcquire('Restauration')?.label).toBe('Restauration');
  });
});
