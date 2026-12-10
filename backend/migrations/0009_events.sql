-- The user's last event cursor. Every event bumps it under the users row lock, held until commit, so a user's
-- cursors commit in order with no gaps, and it outlives deleted events (docs/BACKEND.md#events-and-triggers)
ALTER TABLE users ADD COLUMN event_cursor BIGINT NOT NULL DEFAULT 0;

-- One value per change that can wake an agent or reach the sync stream; each producer adds its kind with
-- ALTER TYPE when it lands
CREATE TYPE event_kind AS ENUM ();

-- One row per change, written in the change's own transaction by `record` (src/events.ts) only. Triggers and
-- the sync stream both read it, so a change is recorded once
CREATE TABLE events (
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  -- The user's event_cursor this event took
  cursor BIGINT NOT NULL,
  kind event_kind NOT NULL,
  -- The id of the row that changed; the kind names its table
  subject BIGINT NOT NULL,
  -- The agent run whose action made the change: its jobs id, kept as run_log id once it finishes.
  -- Unset when the user or a provider made it
  cause BIGINT,
  -- Agents woken in the chain so far: 0 without a cause, else the hop the run started at plus one
  hop INT NOT NULL,
  -- What retention counts from: events are kept 30 days
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, cursor),
  CHECK ((cause IS NULL) = (hop = 0))
);
