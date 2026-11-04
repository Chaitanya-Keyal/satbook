// Pauses work that keeps failing, so a provider outage costs one wait, not one
// per request. In memory only: a restart simply tries again.

const PAUSE_SEC = 30 * 60;
const until = new Map<string, number>();

const nowSec = () => Math.floor(Date.now() / 1000);

export function paused(name: string): boolean {
  return (until.get(name) ?? 0) > nowSec();
}

/** Starts (or extends) the pause, logging once per outage. */
export function pause(name: string, why: string): void {
  if (!paused(name)) console.warn(`rates: ${name} failed (${why}); retrying in 30 min`);
  until.set(name, nowSec() + PAUSE_SEC);
}

export function resume(name: string): void {
  until.delete(name);
}

/** Test hook. */
export function _resetPauses(): void {
  until.clear();
}
