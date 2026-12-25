import { config } from '../config.js';

export interface Semaphore {
  run<T>(fn: () => Promise<T>): Promise<T>;
  getActive(): number;
  getQueued(): number;
}

export function createSemaphore(maxConcurrent: number): Semaphore {
  const limit = Math.max(1, Math.trunc(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];

  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push(() => {
        active += 1;
        resolve();
      });
    });
  };

  const release = (): void => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    getActive: () => active,
    getQueued: () => queue.length,
  };
}

const heavyExcelSemaphore = createSemaphore(config.excelMaxConcurrency);

export function withHeavyExcelSlot<T>(fn: () => Promise<T>): Promise<T> {
  return heavyExcelSemaphore.run(fn);
}
