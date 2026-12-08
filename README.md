# Reliable Webhook Processor

Receives webhooks, stores them, and processes them with background workers.
TypeScript throughout: NestJS (API and workers), PostgreSQL, Next.js (operations page).

## Run

```bash
docker compose up
```

| Service | Address |
| --- | --- |
| Operations page | http://localhost:3000 |
| API | http://localhost:3001 |
| PostgreSQL | localhost:5433 (postgres / postgres) |

Two workers start as `webhook-worker-1` and `webhook-worker-2`. No other setup is needed.
`docker compose up --build` rebuilds after code changes, `docker compose down -v` wipes the data.

Settings (environment variables, shown with defaults): `MAX_ATTEMPTS=5`,
`RETRY_BASE_DELAY_MS=1000`, `RETRY_MAX_DELAY_MS=30000`, `LEASE_MS=10000`,
`WORKER_CONCURRENCY=5`. Example: `MAX_ATTEMPTS=3 docker compose up`.

## Tests

Tests use a real PostgreSQL, in a separate `webhooks_test` database.

```bash
docker compose run --rm --build tests
# or from the host (Node 22):
docker compose up -d db && cd backend && npm ci && npm test
```

## API

| Request | Purpose |
| --- | --- |
| `POST /webhooks` | Store an event. `202` for new and duplicate deliveries |
| `GET /events?status=&limit=` | Latest events (default 100, max 500) |
| `GET /events/:eventId` | One event with attempt history and `processed_orders` rows |
| `POST /events/:eventId/retry` | Retry a permanently failed event |
| `GET /stats` | Count per status and number of processed orders |

```bash
curl -i -X POST localhost:3001/webhooks -H 'Content-Type: application/json' -d '{
  "eventId": "evt_123",
  "type": "order.created",
  "data": { "orderId": "ORD-1001", "customerId": "CUS-42", "simulate": "fail_then_succeed:2" }
}'

curl localhost:3001/events/evt_123
```

## Demonstration scenarios

With the stack running (needs Node 22 on the host):

```bash
cd backend && npm ci
npm run demo -- duplicate     # 10 simultaneous deliveries, 1 row in processed_orders
npm run demo -- retry         # fails twice, then succeeds
npm run demo -- permanent     # always fails, stops after 5 attempts (about 15s)
npm run demo -- manual-retry  # fails 5 times, retried by hand, succeeds on attempt 7
npm run demo -- parallel      # 10 slow events run at the same time
npm run demo -- crash         # docker kill on the busy worker, the other recovers it
npm run demo -- burst         # 500 events at once
```

Without Node, simultaneous duplicates:

```bash
for i in $(seq 10); do
  curl -s -X POST localhost:3001/webhooks -H 'Content-Type: application/json' \
    -d '{"eventId":"evt_dup","type":"order.created","data":{"orderId":"ORD-1"}}' &
done; wait
curl localhost:3001/events/evt_dup
```

Crash recovery by hand:

```bash
curl -X POST localhost:3001/webhooks -H 'Content-Type: application/json' \
  -d '{"eventId":"evt_crash","type":"order.created","data":{"orderId":"ORD-2","simulate":"slow:30"}}'
curl localhost:3001/events/evt_crash   # "lockedBy" shows the worker, e.g. worker-1
docker kill webhook-worker-1           # use the worker shown above
# After about 10s the other worker takes over. Attempt 1 shows as "abandoned".
curl localhost:3001/events/evt_crash
docker compose up -d                   # start the killed worker again
```

## Architecture

```
sender -> API -> PostgreSQL <- worker-1, worker-2
                     ^
        Next.js page reads through the API
```

1. **Ingest.** `INSERT ... ON CONFLICT (event_id) DO NOTHING`, then `202`.
2. **Claim.** A worker takes one due row with `FOR UPDATE SKIP LOCKED`, marks it
   `processing`, increments `attempt_count`, sets a lease and records the attempt.
3. **Heartbeat.** While working, it renews the lease every third of the lease time.
4. **Success.** One transaction marks the event `succeeded`, inserts into
   `processed_orders` and closes the attempt.
5. **Failure.** The event goes back to `pending` with exponential backoff
   (1s, 2s, 4s, 8s), or to `failed` when the attempts are used up.
6. **Crash.** The lease stops being renewed and expires. Another worker claims the
   event and records the old attempt as `abandoned`.

States: `pending -> processing -> succeeded | pending (retry) | failed`.

Tables: `webhook_events` (the queue and current state), `processed_orders` (the
business record), `event_attempts` (history). The column `available_at` means "no
worker may claim this before this time": the retry time while pending, the lease
expiry while processing.

Code to read first: `backend/src/queue/queue.service.ts` (all state changes) and
`backend/src/worker/worker.service.ts` (loop, heartbeat).

## Libraries

- **pg with plain SQL.** The guarantees depend on exact SQL (`SKIP LOCKED`,
  `ON CONFLICT`, conditional updates), so I preferred it visible over an ORM.
- **PostgreSQL as the queue, no Redis or queue library.** Storing the event is also
  enqueueing it, so the two cannot disagree, and the business row commits together
  with the status. The cost is polling and a lower throughput ceiling.
- **class-validator** with the NestJS `ValidationPipe` for request validation.
- **Jest and Supertest** for tests against a real database.
- **Next.js** only, no UI library.

## Correctness guarantees

| Behaviour | Why it holds |
| --- | --- |
| An event is stored before it is acknowledged | `202` is returned after the insert commits |
| At most one `processed_orders` row per `eventId` | Primary key on the event, plus `UNIQUE (event_id)` on the order row |
| `succeeded` and the order row never disagree | Written in the same transaction |
| Two workers cannot claim the same event together | Row lock with `SKIP LOCKED`, then the lease |
| A worker that lost its lease cannot change anything | Every write checks `status = 'processing'` and its own attempt number |
| Long work is not taken over while the worker is healthy | Heartbeat renews the lease |
| No event stays in `processing` forever | Leases expire, and abandoned attempts count towards the limit |
| Worker clock differences do not matter | All lease and retry times use the database clock |

"Exactly once" here means the database write. Processing itself is **at least once**.

## Decisions

- **Same `eventId`, different payload:** the first one wins.
- **Invalid requests** (missing `eventId` or `data.orderId`, unknown `simulate`) get
  `400` and are not stored. This also applies to an invalid redelivery.
- **`MAX_ATTEMPTS` is the total**, including the first attempt.
- **A crashed attempt counts.** Otherwise an event that crashes its worker would loop
  forever. It is picked up again without an extra backoff delay.
- **`fail_then_succeed:N` uses the overall attempt number.** If N is at least the
  limit, the event fails; after a manual retry the numbering continues, so it can
  then succeed.
- **No processing time limit.** `slow:N` longer than the lease is fine because of the
  heartbeat.
- **A worker gives up early** (at 80% of the lease) if it cannot renew, so that it
  stops before another worker may start.
- **Duplicates are judged by `eventId` only.** Two events with the same `orderId`
  give two rows.
- **All event types run the same business action.**

## Known limitations

- If a worker process is **frozen** longer than the lease (paused container, very
  long pause), a second worker can start the event while the first has not stopped.
  The first one's result is discarded, so there is still one row, but a side effect
  outside the database would happen twice.
- A **database outage** longer than the lease abandons the running attempts. Each
  loses one attempt, and one that was on its last attempt becomes `failed`.
- A **crash on the last attempt** marks the event `failed`, even though it might have
  succeeded. Manual retry fixes it.
- **Slow events fill worker slots.** With 2 workers of 5 slots, 10 very long events
  delay everything behind them.
- **CPU-heavy work** would block the Node event loop and the heartbeat, causing false
  takeovers.
- **Stopping a worker** waits for running events. Docker kills it after 10s, and the
  lease then recovers them, at the cost of one attempt.
- **Polling:** up to about 500ms delay when idle, and idle workers still query the
  database.
- **No jitter** on retries, so events that fail together retry together.
- Tables **grow without limit**, and the event list has no pagination.
- **No authentication or signature check** (out of scope). Ports listen on localhost only.
- A string containing the `\u0000` character returns `500`, because PostgreSQL cannot
  store it.
- Tables are created at startup. There are **no migrations**.

## What I would do next

1. **Pass `eventId` as an idempotency key to real downstream services.** This is the
   main gap once the work leaves the database.
2. **Metrics and alerts** (queue depth, oldest pending event, failures, expired
   leases), so problems are seen before a sender reports them.
3. **A time limit per attempt** and a difference between retryable and permanent
   errors, to protect worker slots.
4. **Migrations and data retention**, needed before the schema or data grows.
5. **Retry jitter and `LISTEN/NOTIFY`**, which matter only at higher load.
