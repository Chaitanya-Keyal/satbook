// Price history the chart needs is fetched in the background, so no request
// ever waits on a provider. One run per job at a time; a failed run pauses the
// job (see ./cooldown), and a run that still leaves gaps the provider has
// nothing for yet can keep it quiet for a while instead of retrying per poll.

import { pause, paused, resume } from './cooldown';

const runs = new Map<string, Promise<void>>();
const quietUntil = new Map<string, number>();

const nowSec = () => Math.floor(Date.now() / 1000);

export interface RunResult {
  /** More to fetch. */
  backfilling: boolean;
  /** A provider gave nothing: pause, try again later. */
  failed: boolean;
}

/**
 * Starts `run` unless it is already running, not `needed`, paused or quiet.
 * Says whether a caller should poll for more.
 */
export function inBackground(
  name: string,
  needed: boolean,
  run: () => Promise<RunResult>,
  quietSec = 0
): { backfilling: boolean } {
  if (runs.has(name)) return { backfilling: true };
  if (!needed || paused(name) || nowSec() < (quietUntil.get(name) ?? 0))
    return { backfilling: false };
  const job = run()
    .then((r) => {
      if (r.failed) return pause(name, 'no data from the provider');
      resume(name);
      if (r.backfilling && quietSec > 0) quietUntil.set(name, nowSec() + quietSec);
    })
    .catch((e) => pause(name, e instanceof Error ? e.message : String(e)))
    .finally(() => runs.delete(name));
  runs.set(name, job);
  return { backfilling: true };
}

/** Test hooks. */
export async function _settled(): Promise<void> {
  await Promise.all([...runs.values()]);
}
export function _resetBackground(): void {
  runs.clear();
  quietUntil.clear();
}
