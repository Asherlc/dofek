CREATE TABLE fitness.activity_imu_reconciliation_outbox (
  activity_id uuid PRIMARY KEY REFERENCES fitness.activity (id) ON DELETE CASCADE,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  replay_cursor jsonb,
  last_attempted_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX activity_imu_reconciliation_outbox_last_attempted_at_idx
ON fitness.activity_imu_reconciliation_outbox (last_attempted_at, activity_id);
--> statement-breakpoint
CREATE FUNCTION fitness.queue_activity_imu_reconciliation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
    ROW(NEW.started_at, NEW.ended_at, NEW.user_id, NEW.group_id, NEW.deleted_at,
        NEW.provider_absent_at, NEW.provider_type) IS NOT DISTINCT FROM
    ROW(OLD.started_at, OLD.ended_at, OLD.user_id, OLD.group_id, OLD.deleted_at,
        OLD.provider_absent_at, OLD.provider_type)
  THEN
    RETURN NEW;
  END IF;

  INSERT INTO fitness.activity_imu_reconciliation_outbox (activity_id)
  VALUES (NEW.id)
  ON CONFLICT (activity_id) DO UPDATE SET revision = excluded.revision, replay_cursor = NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER queue_activity_imu_reconciliation_trigger
AFTER INSERT OR UPDATE OF started_at, ended_at, user_id, group_id, deleted_at,
provider_absent_at, provider_type
ON fitness.activity
FOR EACH ROW
WHEN (
  new.ended_at > new.started_at AND new.deleted_at IS NULL
  AND new.provider_absent_at IS NULL AND new.provider_type <> 'climbing_log'
)
EXECUTE FUNCTION fitness.queue_activity_imu_reconciliation();
--> statement-breakpoint
SELECT fitness.refresh_account_erasure_write_fences();
