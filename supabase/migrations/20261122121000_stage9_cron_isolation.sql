-- A failed owner's queue is rolled back independently; later owners still run.
-- Keep the original function signature and privileges from stage 8.
CREATE OR REPLACE FUNCTION nexo.automation_cron_queue() RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE o record; total integer:=0;
BEGIN
 FOR o IN SELECT owner_id FROM nexo.automation_owners() LOOP
  BEGIN
   PERFORM set_config('nexo.owner_id',o.owner_id::text,true);
   EXECUTE 'SET LOCAL ROLE nexo_runtime';
   total:=total+nexo.enqueue_due_reminders(o.owner_id);
   EXECUTE 'RESET ROLE';
  EXCEPTION WHEN OTHERS THEN
   -- A subtransaction restores the caller role and the owner's local setting.
   -- Only the SQLSTATE is retained; no personal content enters logs.
   RAISE WARNING 'automation_owner_queue_failed sqlstate=%',SQLSTATE;
  END;
 END LOOP;
 PERFORM set_config('nexo.owner_id','',true);
 RETURN total;
END $$;
