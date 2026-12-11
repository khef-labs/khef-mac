-- UP
CREATE TABLE browser.tab_parking (
  machine text PRIMARY KEY,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  instance text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('preview','parking','restoring')),
  kept integer NOT NULL,
  items jsonb NOT NULL
);
-- DOWN
DROP TABLE browser.tab_parking;
