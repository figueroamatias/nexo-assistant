-- Historical timestamps contain no provider payload or personal content.
ALTER TABLE nexo.automation_runs ADD COLUMN last_success_at timestamptz,
 ADD COLUMN last_failure_at timestamptz;
UPDATE nexo.automation_runs SET last_success_at=CASE WHEN last_status='ok' THEN last_run_at END,
 last_failure_at=CASE WHEN last_status='failed' THEN last_run_at END;
