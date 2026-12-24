BEGIN;

ALTER TABLE nexo.calendar_events ADD COLUMN calendar_name text NULL;
ALTER TABLE nexo.calendar_events ADD CONSTRAINT calendar_events_calendar_name_check
  CHECK(calendar_name IS NULL OR calendar_name ~ '^[[:alnum:]ÁÉÍÓÚÜÑáéíóúüñ ._-]{1,40}$');

COMMIT;
