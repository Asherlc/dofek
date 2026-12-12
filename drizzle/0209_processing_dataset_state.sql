-- Structural per-dataset processing state maintained by triggers from the
-- append-only stage-event and operation-output ledgers. Rows are created when
-- a summary stage event or an output first references a dataset; has_output
-- only flips false -> true, and each stage column tracks the newest summary
-- sequence independently. The processing readers still query the ledgers in
-- this phase; the partial indexes below mirror the awaiting-analytics and
-- awaiting-cache-refresh candidate predicates for the later cutover.
CREATE TABLE fitness.processing_dataset_state (
  operation_id uuid NOT NULL CONSTRAINT processing_dataset_state_operation_fk REFERENCES fitness.processing_operation (id) ON DELETE CASCADE,
  dataset_key text NOT NULL,
  has_output boolean DEFAULT false NOT NULL,
  analytics_sequence bigint,
  analytics_status text,
  cache_sequence bigint,
  cache_status text,
  CONSTRAINT processing_dataset_state_pkey PRIMARY KEY (operation_id, dataset_key)
);
--> statement-breakpoint
CREATE INDEX processing_dataset_state_awaiting_analytics_idx ON fitness.processing_dataset_state USING btree (operation_id, dataset_key) WHERE has_output AND coalesce(analytics_status, '') NOT IN ('succeeded', 'skipped', 'failed', 'cancelled');
--> statement-breakpoint
CREATE INDEX processing_dataset_state_awaiting_cache_refresh_idx ON fitness.processing_dataset_state USING btree (operation_id, dataset_key) WHERE has_output AND analytics_status IN ('succeeded', 'skipped') AND coalesce(cache_status, '') NOT IN ('succeeded', 'skipped', 'failed', 'cancelled');
--> statement-breakpoint
CREATE FUNCTION fitness.mark_processing_dataset_output() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO fitness.processing_dataset_state (operation_id, dataset_key, has_output)
  VALUES (NEW.operation_id, NEW.dataset_key, true)
  ON CONFLICT (operation_id, dataset_key) DO UPDATE
    SET has_output = true
    WHERE NOT processing_dataset_state.has_output;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER processing_operation_output_dataset_state AFTER INSERT ON fitness.processing_operation_output FOR EACH ROW EXECUTE FUNCTION fitness.mark_processing_dataset_output();
--> statement-breakpoint
CREATE FUNCTION fitness.sync_processing_dataset_state_stage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- UPDATE-first: an INSERT ... ON CONFLICT against an existing row pays
  -- both INSERT and UPDATE erasure-fence evaluations (~4.2s vs ~3s for
  -- 5000 summaries), while a plain UPDATE pays only UPDATE. When the
  -- UPDATE matches no row (row absent, or stale/equal sequence), fall
  -- through to the upsert unchanged: it creates the row and resolves a
  -- concurrent-insert race, and its sequence guard still rejects stale
  -- rows.
  IF NEW.stage = 'analytics' THEN
    UPDATE fitness.processing_dataset_state
       SET analytics_sequence = NEW.sequence,
           analytics_status = NEW.status
     WHERE operation_id = NEW.operation_id
       AND dataset_key = NEW.dataset_key
       AND (analytics_sequence IS NULL OR analytics_sequence < NEW.sequence);
    IF FOUND THEN
      RETURN NEW;
    END IF;
    INSERT INTO fitness.processing_dataset_state (operation_id, dataset_key, analytics_sequence, analytics_status)
    VALUES (NEW.operation_id, NEW.dataset_key, NEW.sequence, NEW.status)
    ON CONFLICT (operation_id, dataset_key) DO UPDATE
      SET analytics_sequence = EXCLUDED.analytics_sequence,
          analytics_status = EXCLUDED.analytics_status
      WHERE processing_dataset_state.analytics_sequence IS NULL
         OR processing_dataset_state.analytics_sequence < EXCLUDED.analytics_sequence;
  ELSIF NEW.stage = 'cache_refresh' THEN
    UPDATE fitness.processing_dataset_state
       SET cache_sequence = NEW.sequence,
           cache_status = NEW.status
     WHERE operation_id = NEW.operation_id
       AND dataset_key = NEW.dataset_key
       AND (cache_sequence IS NULL OR cache_sequence < NEW.sequence);
    IF FOUND THEN
      RETURN NEW;
    END IF;
    INSERT INTO fitness.processing_dataset_state (operation_id, dataset_key, cache_sequence, cache_status)
    VALUES (NEW.operation_id, NEW.dataset_key, NEW.sequence, NEW.status)
    ON CONFLICT (operation_id, dataset_key) DO UPDATE
      SET cache_sequence = EXCLUDED.cache_sequence,
          cache_status = EXCLUDED.cache_status
      WHERE processing_dataset_state.cache_sequence IS NULL
         OR processing_dataset_state.cache_sequence < EXCLUDED.cache_sequence;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER processing_stage_event_dataset_state AFTER INSERT ON fitness.processing_stage_event FOR EACH ROW WHEN (new.model_name IS null AND new.dataset_key IS NOT null AND new.stage IN ('analytics', 'cache_refresh')) EXECUTE FUNCTION fitness.sync_processing_dataset_state_stage();
