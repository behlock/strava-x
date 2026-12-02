-- Latest version whose change (delete, edit, privacy, deauth) requires a full library fetch.
-- Caches at or above it may fetch only newer activities.
ALTER TABLE athlete_activity_versions ADD COLUMN full_sync_version BIGINT NOT NULL DEFAULT 0;

-- Strava `after` filters by start time, so late or back-dated uploads are fetched by ID.
-- Rows older than the daily full reconciliation are pruned on write.
CREATE TABLE athlete_created_activities (
  athlete_id BIGINT NOT NULL,
  activity_id TEXT NOT NULL,
  version BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (athlete_id, activity_id)
);
