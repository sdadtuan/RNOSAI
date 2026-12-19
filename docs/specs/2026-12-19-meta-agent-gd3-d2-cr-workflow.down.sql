-- GĐ3 D2 down. Run before the D1 downs. Removes only what gd3-d2-cr-workflow added.
DROP TABLE IF EXISTS meta_cr_object_locks;
DROP TABLE IF EXISTS meta_workflow_steps;
DROP FUNCTION IF EXISTS ptt_meta_workflow_steps_no_change();
DROP TRIGGER IF EXISTS ptt_meta_cr_approvals_block_truncate ON change_request_approvals;

-- Back to the D1 form and name of the meta_call_key check.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'meta_workflow_jobs_meta_call_key_check'
             AND conrelid = 'meta_workflow_jobs'::regclass) THEN
    ALTER TABLE meta_workflow_jobs DROP CONSTRAINT meta_workflow_jobs_meta_call_key_check;
    ALTER TABLE meta_workflow_jobs ADD CONSTRAINT meta_workflow_jobs_check
      CHECK (NOT writes_meta OR meta_call_key IS NOT NULL);
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = 'gd3-d2-cr-workflow';
