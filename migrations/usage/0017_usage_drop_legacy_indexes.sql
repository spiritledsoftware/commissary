-- Drop six obsolete pre-org / unused secondary indexes on `usage_records` (`0001_usage_records.sql`,
-- `0002_usage_sessions.sql`). Every production read and delete leads with `org_id = ?` and is served by the five
-- remaining org-scoped indexes (`usage_records_org`, `usage_records_org_unpriced`, `usage_records_org_member`,
-- `usage_records_org_unexported_models`, `usage_records_org_area`). Dropping these six indexes cuts secondary indexes
-- from 11 to 5 and D1 write amplification from 12 to 6 rows written per INSERT (-50%), frees B-tree pages for reuse,
-- and speeds up retention pruning without touching table data.
--
-- Forward only, like every migration here: safe to apply before Workers deploy (no query uses `INDEXED BY`).
-- To roll back, recreate the dropped indexes:
--   CREATE INDEX IF NOT EXISTS usage_records_requested_at ON usage_records (requested_at);
--   CREATE INDEX IF NOT EXISTS usage_records_principal ON usage_records (principal_id, requested_at);
--   CREATE INDEX IF NOT EXISTS usage_records_model ON usage_records (model, requested_at);
--   CREATE INDEX IF NOT EXISTS usage_records_auth ON usage_records (auth_id, requested_at);
--   CREATE INDEX IF NOT EXISTS usage_records_unexported ON usage_records (requested_at) WHERE exported_at IS NULL;
--   CREATE INDEX IF NOT EXISTS usage_records_session ON usage_records (session_id, requested_at) WHERE session_id IS NOT NULL;
DROP INDEX IF EXISTS usage_records_requested_at;
DROP INDEX IF EXISTS usage_records_principal;
DROP INDEX IF EXISTS usage_records_model;
DROP INDEX IF EXISTS usage_records_auth;
DROP INDEX IF EXISTS usage_records_unexported;
DROP INDEX IF EXISTS usage_records_session;
