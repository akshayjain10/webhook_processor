export const SCHEMA = `
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id       TEXT PRIMARY KEY,
  type           TEXT NOT NULL,
  payload        JSONB NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'processing', 'succeeded', 'failed')),
  -- Total attempts ever made. Only goes up, so it also works as a fencing token.
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  -- Attempts used before the current retry budget (changed by a manual retry).
  attempt_offset INTEGER NOT NULL DEFAULT 0,
  -- Earliest time a worker may claim this row.
  -- pending: when the next attempt is due. processing: when the lease expires.
  available_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by      TEXT,
  last_error     TEXT,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhook_events_claim_idx
  ON webhook_events (available_at) WHERE status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS webhook_events_received_idx
  ON webhook_events (received_at DESC);

CREATE TABLE IF NOT EXISTS processed_orders (
  order_id     TEXT NOT NULL,
  event_id     TEXT NOT NULL UNIQUE REFERENCES webhook_events (event_id),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_attempts (
  event_id       TEXT NOT NULL REFERENCES webhook_events (event_id),
  attempt_number INTEGER NOT NULL,
  worker_id      TEXT NOT NULL,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ,
  result         TEXT CHECK (result IN ('success', 'failure', 'abandoned')),
  error          TEXT,
  PRIMARY KEY (event_id, attempt_number)
);
`;
