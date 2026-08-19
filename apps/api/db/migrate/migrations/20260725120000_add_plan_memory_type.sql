-- Migration: Add plan memory type
-- Adds a memory type for implementation plans, project plans, and structured work plans.

-- UP

INSERT INTO memory_types (name, description)
VALUES ('plan', 'Implementation plans, project plans, and structured work plans')
ON CONFLICT (name, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000')) DO UPDATE SET
  description = EXCLUDED.description;

INSERT INTO memory_type_statuses (memory_type_id, status_value, display_name, description, sort_order)
SELECT mt.id, v.status_value, v.display_name, v.description, v.sort_order
FROM memory_types mt
CROSS JOIN (VALUES
  ('draft', 'Draft', 'Plan is being written or refined', 0),
  ('active', 'Active', 'Plan is current and ready to execute', 1),
  ('approved', 'Approved', 'Plan has been reviewed and accepted', 2),
  ('completed', 'Completed', 'Plan has been executed', 3),
  ('archived', 'Archived', 'Plan is retained for reference', 4)
) AS v(status_value, display_name, description, sort_order)
WHERE mt.name = 'plan'
ON CONFLICT (memory_type_id, status_value) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  description = EXCLUDED.description,
  sort_order = EXCLUDED.sort_order;

-- DOWN

DELETE FROM memory_type_statuses
WHERE memory_type_id = (SELECT id FROM memory_types WHERE name = 'plan' AND parent_id IS NULL);

DELETE FROM memory_types
WHERE name = 'plan' AND parent_id IS NULL;
