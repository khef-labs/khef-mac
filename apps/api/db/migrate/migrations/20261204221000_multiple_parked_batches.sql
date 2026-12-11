-- UP
-- Stable saved batches do not occupy the single working-operation slot.
DROP INDEX browser.parking_one_active_machine;
CREATE UNIQUE INDEX parking_one_active_machine ON browser.parking_batches(machine)
WHERE finished_at IS NULL AND phase <> 'parked';

-- DOWN
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM browser.parking_batches WHERE finished_at IS NULL GROUP BY machine HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Finish or delete extra saved batches before downgrading multiple parked batches';
  END IF;
END $$;
DROP INDEX browser.parking_one_active_machine;
CREATE UNIQUE INDEX parking_one_active_machine ON browser.parking_batches(machine) WHERE finished_at IS NULL;
