-- How far one side effect got: pending is written and committed before the call, completed or failed
-- after it. No row means it was never attempted (docs/BACKEND.md#side-effects)
CREATE TYPE side_effect_status AS ENUM ('pending', 'completed', 'failed');

-- One row per external action, so a replayed key returns the recorded result instead of calling again
CREATE TABLE ledger (
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  -- Names one intended action: client-generated for a user's mutation, derived by a job for its own.
  -- Scoped to the user, so one user's key never returns another's result
  key TEXT NOT NULL,
  status side_effect_status NOT NULL,
  -- The provider's answer or refusal as a protobuf message; set exactly once the call has ended
  result BYTEA,
  PRIMARY KEY (user_id, key),
  CHECK ((status = 'pending') = (result IS NULL))
);
