import { ServiceUnavailableException } from '@nestjs/common';
import { setTimeout as wait } from 'node:timers/promises';
import { channel } from 'node:diagnostics_channel';

const retries = channel('altura.transaction.retry');

export function isWriteConflict(error: unknown): boolean {
  const e = error as { code?: string; meta?: { code?: string } } | null;
  return (
    e?.code === 'P2034' ||
    (e?.code === 'P2010' && (e.meta?.code === '40001' || e.meta?.code === '40P01'))
  );
}

// Retry the entire transaction after rollback. No provider calls or other external effects.
export async function retryTransaction<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isWriteConflict(error)) throw error;
      if (attempt === 6) {
        throw new ServiceUnavailableException('Write contention. Retry with the same request key.');
      }
      const delay = 5 * 2 ** attempt;
      await wait(delay + Math.floor(Math.random() * delay));
      if (retries.hasSubscribers) retries.publish({ retry: attempt + 1 });
    }
  }
}
