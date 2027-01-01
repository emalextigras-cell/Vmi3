import { describe, expect, it } from 'vitest';
import { DataOperationLock, SerialQueue } from './data-operation';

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

describe('file série des opérations journal', () => {
  it('export lancé pendant une écriture attend et voit son résultat', async () => {
    const queue = new SerialQueue();
    const order: string[] = [];
    let journal = 'avant';
    const write = queue.run(async () => {
      order.push('ecriture-debut');
      await Promise.resolve();
      journal = 'apres';
      order.push('ecriture-fin');
    });
    const exported = queue.run(async () => {
      order.push('export');
      return journal;
    });
    await write;
    // Cas fautif fermé : sans file, l'export lisait « avant ».
    expect(await exported).toBe('apres');
    expect(order).toEqual(['ecriture-debut', 'ecriture-fin', 'export']);
  });

  it('un échec reste visible et ne bloque pas le voisin sain', async () => {
    const queue = new SerialQueue();
    const failing = queue.run(async () => { throw new Error('stockage'); });
    const healthy = queue.run(async () => 'ok');
    await expect(failing).rejects.toThrow('stockage');
    expect(await healthy).toBe('ok');
  });
});
