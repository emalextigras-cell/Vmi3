/** Verrou unique des opérations qui écrivent ou exportent les données. */
export interface DataOperation {
  id: number;
  label: string;
}

export class DataOperationLock {
  private current: DataOperation | null = null;
  private nextId = 1;

  get active(): DataOperation | null { return this.current; }

  tryAcquire(label: string): DataOperation | null {
    if (this.current) return null;
    this.current = { id: this.nextId++, label };
    return this.current;
  }

  release(operation: DataOperation): boolean {
    if (this.current?.id !== operation.id) return false;
    this.current = null;
    return true;
  }
}

/**
 * File série : les opérations s'exécutent une à une, dans l'ordre de
 * lancement. Une opération qui échoue rend son échec à son appelant
 * sans bloquer ni avaler les suivantes.
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
