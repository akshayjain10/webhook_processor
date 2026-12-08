/**
 * Reproduces the demonstration scenarios against a running stack.
 * Usage: npm run demo -- <duplicate|retry|permanent|manual-retry|parallel|crash|burst>
 */
import { execFileSync } from 'node:child_process';

const API = process.env.API_URL ?? 'http://localhost:3001';
const run = Date.now().toString(36); // keeps event ids unique between runs

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}`);
  return response.json();
}

function send(eventId: string, simulate: string) {
  return call('/webhooks', {
    eventId,
    type: 'order.created',
    data: { orderId: `ORD-${eventId}`, customerId: 'CUS-42', simulate },
  });
}

const getEvent = (eventId: string) => call(`/events/${eventId}`);

async function waitFor(eventId: string, statuses = ['succeeded', 'failed'], seconds = 180) {
  for (let i = 0; i < seconds * 4; i++) {
    const event = await getEvent(eventId);
    if (statuses.includes(event.status)) return event;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${eventId}`);
}

function show(event: any) {
  console.log(`\n${event.eventId}: ${event.status} after ${event.attemptCount} attempt(s)`);
  console.table(
    event.attempts.map((a: any) => ({
      attempt: a.attemptNumber,
      worker: a.workerId,
      started: a.startedAt.slice(11, 23),
      finished: a.finishedAt?.slice(11, 23),
      result: a.result,
      error: a.error,
    })),
  );
  console.log(`Rows in processed_orders: ${event.processedOrders.length}`);
}

const scenarios: Record<string, () => Promise<void>> = {
  async duplicate() {
    const id = `dup-${run}`;
    const replies = await Promise.all(Array.from({ length: 10 }, () => send(id, 'ok')));
    console.log(`Sent 10 at once. New: ${replies.filter((r) => !r.duplicate).length}`);
    await waitFor(id);
    await send(id, 'ok');
    show(await getEvent(id));
  },

  async retry() {
    const id = `retry-${run}`;
    await send(id, 'fail_then_succeed:2');
    show(await waitFor(id));
  },

  async permanent() {
    const id = `perm-${run}`;
    await send(id, 'always_fail');
    console.log('Waiting for the retries to run out (about 15s with defaults)...');
    show(await waitFor(id));
  },

  async 'manual-retry'() {
    const id = `manual-${run}`;
    await send(id, 'fail_then_succeed:6');
    console.log('Fails 6 times, limit is 5. Waiting...');
    show(await waitFor(id));
    await call(`/events/${id}/retry`, undefined, 'POST');
    console.log('\nRetried manually. Waiting...');
    show(await waitFor(id, ['succeeded']));
  },

  async parallel() {
    const ids = Array.from({ length: 10 }, (_, i) => `par-${run}-${i}`);
    const start = Date.now();
    await Promise.all(ids.map((id) => send(id, 'slow:5')));
    const events = await Promise.all(ids.map((id) => waitFor(id)));
    console.table(
      events.map((e) => ({
        event: e.eventId,
        worker: e.attempts[0].workerId,
        started: e.attempts[0].startedAt.slice(11, 23),
        status: e.status,
      })),
    );
    const seconds = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`10 events of 5s each finished in ${seconds}s (one at a time: 50s)`);
  },

  async crash() {
    const id = `crash-${run}`;
    await send(id, 'slow:20');
    const { lockedBy } = await waitFor(id, ['processing']);
    const container = `webhook-${lockedBy}`;
    console.log(`${lockedBy} is processing ${id}`);
    await sleep(2000);

    let killed = false;
    try {
      execFileSync('docker', ['kill', container], { stdio: 'ignore' });
      killed = true;
      console.log(`Ran: docker kill ${container}`);
    } catch {
      console.log(`Could not run docker. Kill it yourself now: docker kill ${container}`);
    }

    console.log('Waiting for the lease to expire and another worker to take over...');
    show(await waitFor(id));
    if (killed) {
      execFileSync('docker', ['start', container]);
      console.log(`Restarted ${container}`);
    }
  },

  async burst() {
    const ids = Array.from({ length: 500 }, (_, i) => `burst-${run}-${i}`);
    const start = Date.now();
    await Promise.all(ids.map((id) => send(id, 'ok')));
    console.log(`500 events accepted in ${Date.now() - start}ms`);

    for (;;) {
      const before = Date.now();
      const stats = await call('/stats');
      const open = stats.pending + stats.processing;
      console.log(`open: ${open}, /stats answered in ${Date.now() - before}ms`);
      if (open === 0) break;
      await sleep(500);
    }

    const events = await Promise.all(ids.map(getEvent));
    const succeeded = events.filter((e) => e.status === 'succeeded').length;
    const orders = events.reduce((sum, e) => sum + e.processedOrders.length, 0);
    console.log(`succeeded: ${succeeded}/500, processed_orders rows: ${orders}`);
    console.log(`Total time: ${((Date.now() - start) / 1000).toFixed(1)}s`);
  },
};

const scenario = scenarios[process.argv[2]];
if (!scenario) {
  console.error(`Usage: npm run demo -- <${Object.keys(scenarios).join('|')}>`);
  process.exit(1);
}
scenario().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
