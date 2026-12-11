-- Add confirmed_recording_activity_id to activity_group
-- This stores the user-confirmed original recording activity for mixed-type Yoga/Stretching merges

-- No foreign key: a reverse FK from activity_group to activity would close a
-- cycle with activity_user_group_fk, which the account-erasure planner
-- rejects. The serving views validate that the stored ID is still a live
-- member of the group and ignore it otherwise (same precedent as
-- anchor_activity_id).

ALTER TABLE fitness.activity_group ADD COLUMN confirmed_recording_activity_id uuid;

-- Classification chosen by a manual merge that carried a confirmed original
-- (or a prior manual classification) into an ordinary same-type span merge.
-- It outranks the representative fallback in the serving views so the
-- confirmed type survives the span merge and automatic consolidation.
ALTER TABLE fitness.activity_group ADD COLUMN manual_merge_canonical_type fitness.canonical_activity_type;
