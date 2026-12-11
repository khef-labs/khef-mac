-- UP
CREATE TABLE browser.library_removals (
  machine text NOT NULL,
  page_id bigint NOT NULL REFERENCES browser.pages ON DELETE CASCADE,
  removed_at timestamptz NOT NULL,
  PRIMARY KEY (machine,page_id)
);

-- DOWN
DROP TABLE browser.library_removals;
