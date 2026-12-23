export const schema = `
  CREATE TABLE IF NOT EXISTS monitors (
    id text PRIMARY KEY,
    name text NOT NULL,
    url text NOT NULL,
    expected_status integer NOT NULL,
    timeout_ms integer NOT NULL,
    created_at timestamptz NOT NULL,
    simulated_outage boolean NOT NULL DEFAULT false,
    position bigint GENERATED ALWAYS AS IDENTITY
  );

  CREATE TABLE IF NOT EXISTS check_results (
    id text PRIMARY KEY,
    monitor_id text NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    checked_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('up', 'degraded', 'down')),
    http_status integer,
    latency_ms integer NOT NULL,
    error text,
    position bigint GENERATED ALWAYS AS IDENTITY
  );
  CREATE INDEX IF NOT EXISTS check_results_latest
    ON check_results (monitor_id, checked_at DESC, position DESC);
  CREATE INDEX IF NOT EXISTS check_results_expiry ON check_results (checked_at);

  -- Preserve incident history and the service name after a monitor is removed.
  CREATE TABLE IF NOT EXISTS incidents (
    id text PRIMARY KEY,
    monitor_id text NOT NULL,
    monitor_name text NOT NULL,
    opened_at timestamptz NOT NULL,
    resolved_at timestamptz,
    detail text NOT NULL,
    root_cause text,
    position bigint GENERATED ALWAYS AS IDENTITY
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_open_incident_per_monitor
    ON incidents (monitor_id) WHERE resolved_at IS NULL;
  CREATE INDEX IF NOT EXISTS incidents_latest ON incidents (opened_at DESC, position DESC);

  CREATE TABLE IF NOT EXISTS webhook_logs (
    id text PRIMARY KEY,
    incident_id text NOT NULL REFERENCES incidents(id),
    monitor_name text NOT NULL,
    event text NOT NULL CHECK (event IN ('incident.opened', 'incident.resolved')),
    channel text NOT NULL,
    created_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'simulated_delivery', 'delivered', 'failed')),
    http_status integer,
    payload jsonb NOT NULL,
    position bigint GENERATED ALWAYS AS IDENTITY,
    UNIQUE (incident_id, event)
  );
  CREATE INDEX IF NOT EXISTS webhook_logs_latest ON webhook_logs (created_at DESC, position DESC);
`
