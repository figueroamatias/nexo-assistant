BEGIN;

ALTER TABLE nexo.automation_runs DROP CONSTRAINT automation_runs_task_check;
ALTER TABLE nexo.automation_runs ADD CONSTRAINT automation_runs_task_check
  CHECK(task IN ('gmail.personal','gmail.university','calendar','notes','summary.morning'));

COMMIT;
