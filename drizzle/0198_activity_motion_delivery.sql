CREATE TABLE fitness.activity_motion_delivery (
  user_id uuid NOT NULL REFERENCES fitness.user_profile (id) ON DELETE CASCADE,
  activity_id uuid NOT NULL,
  provider_id text NOT NULL,
  device_id text NOT NULL,
  sample_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL,
  operation_revision bigint NOT NULL,
  generation bigint NOT NULL,
  device_type text NOT NULL,
  device_name text,
  PRIMARY KEY (user_id, activity_id, provider_id, device_id),
  CONSTRAINT activity_motion_delivery_activity_owner_fkey FOREIGN KEY (user_id, activity_id)
    REFERENCES fitness.activity (user_id, id) ON DELETE CASCADE,
  CONSTRAINT activity_motion_delivery_generation_nonnegative CHECK (generation >= 0),
  CONSTRAINT activity_motion_delivery_device_type_nonempty CHECK (device_type <> ''),
  CONSTRAINT activity_motion_delivery_device_name_nonempty CHECK (device_name IS NULL OR device_name <> '')
);
--> statement-breakpoint
CREATE INDEX activity_motion_delivery_provider_generation_idx
  ON fitness.activity_motion_delivery (user_id, provider_id, generation);
