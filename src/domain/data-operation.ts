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
