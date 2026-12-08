import { setTimeout as delay } from 'node:timers/promises';

export const SIMULATE_PATTERN = /^(ok|always_fail|fail_then_succeed:\d+|slow:\d+(\.\d+)?)$/;

/** Sleeps in steps because a single timer cannot be longer than about 24 days. */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await delay(Math.min(end - Date.now(), 60_000), undefined, { signal });
  }
}

/** Stands in for the unreliable downstream work. Throws to signal a failed attempt. */
export async function runSimulation(
  simulate: string | undefined,
  attempt: number,
  signal: AbortSignal,
): Promise<void> {
  const [mode, value] = (simulate ?? 'ok').split(':');

  if (mode === 'always_fail') {
    throw new Error('Simulated failure (always_fail)');
  }
  if (mode === 'fail_then_succeed' && attempt <= Number(value)) {
    throw new Error(`Simulated failure on attempt ${attempt} (${simulate})`);
  }
  if (mode === 'slow') {
    await sleep(Number(value) * 1000, signal);
  }
}
