-- Migration: Fix Canvas Children Built In
-- Created: 2026-09-20T21:10:28.984Z
--
-- 20260311083135_fix_canvas_built_in_flags.sql set built_in = TRUE on the
-- canvas parent type but never touched its children (widget, animation,
-- prototype, quiz), which still default to FALSE from the column's default.
-- Every other parent/children pair (knowledge -> commands/context/pattern)
-- has built_in = TRUE on both parent and children.
--
-- The practical effect: memory-types.test.ts's beforeEach runs
-- `DELETE FROM memory_types WHERE built_in = FALSE`, which deletes
-- widget/animation/prototype/quiz outright. Any test (or real usage) that
-- creates a canvas-child memory after that test has run in the same DB
-- session fails with "Invalid memory type: widget".

-- UP

UPDATE memory_types
SET built_in = TRUE
WHERE name IN ('widget', 'animation', 'prototype', 'quiz');

-- DOWN

UPDATE memory_types
SET built_in = FALSE
WHERE name IN ('widget', 'animation', 'prototype', 'quiz');
