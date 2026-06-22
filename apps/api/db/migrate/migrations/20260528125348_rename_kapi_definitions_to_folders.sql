-- Migration: Rename Kapi Definitions To Folders
-- Created: 2026-05-28T17:53:48.806Z
--
-- "Definitions" was the original name for the kapi sidebar grouping concept,
-- inherited from how the schema was first sketched. In the UI these rows are
-- presented as folders (collapsible groups under a collection), and the term
-- "definition" collides with the kdag "job definition" concept in nearly
-- every conversation about kapi. This migration renames the kapi side so the
-- vocabulary matches the user-facing model.
--
-- Two related concepts get renamed in lockstep:
--   kapi.definitions     -> kapi.folders     (top-level grouping under a collection)
--   kapi.request_folders -> kapi.subfolders  (nested groups inside a folder)
--
-- And the FK columns referencing them:
--   requests.definition_id            -> requests.folder_id
--   requests.folder_id (subfolder FK) -> requests.subfolder_id
--   request_folders.definition_id     -> subfolders.folder_id
--   request_folders.parent_id         -> subfolders.parent_id (unchanged)
--   runs.definition_id                -> runs.folder_id
--
-- Indexes, constraints, and FK constraints are renamed to match.
--
-- kdag.job_definitions is a separate concept and is NOT touched by this
-- migration.

-- UP

-- Step 1: rename the requests.folder_id (subfolder FK) BEFORE renaming the
-- definitions->folders column. This avoids a name collision where the
-- requests table would briefly have two folder_id columns / two
-- *_folder_id_fkey constraints mid-migration.
ALTER TABLE kapi.requests RENAME COLUMN folder_id TO subfolder_id;
ALTER INDEX kapi.idx_kapi_requests_folder RENAME TO idx_kapi_requests_subfolder;
ALTER TABLE kapi.requests
  RENAME CONSTRAINT requests_folder_id_fkey TO requests_subfolder_id_fkey;

-- Step 2: rename request_folders -> subfolders, and its definition_id FK
-- column to folder_id (because the table it points to is about to be folders).
ALTER TABLE kapi.request_folders RENAME TO subfolders;
ALTER TABLE kapi.subfolders RENAME COLUMN definition_id TO folder_id;
ALTER INDEX kapi.request_folders_pkey RENAME TO subfolders_pkey;
ALTER INDEX kapi.idx_kapi_request_folders_definition RENAME TO idx_kapi_subfolders_folder;
ALTER INDEX kapi.idx_kapi_request_folders_parent RENAME TO idx_kapi_subfolders_parent;

-- Step 3: rename the FK constraints on the old request_folders table.
ALTER TABLE kapi.subfolders
  RENAME CONSTRAINT request_folders_definition_id_fkey TO subfolders_folder_id_fkey;
ALTER TABLE kapi.subfolders
  RENAME CONSTRAINT request_folders_parent_id_fkey TO subfolders_parent_id_fkey;

-- Step 4: rename the definitions table itself, plus its indexes / constraints.
ALTER TABLE kapi.definitions RENAME TO folders;
ALTER INDEX kapi.definitions_pkey RENAME TO folders_pkey;
ALTER INDEX kapi.idx_kapi_definitions_collection RENAME TO idx_kapi_folders_collection;
ALTER INDEX kapi.idx_kapi_definitions_updated RENAME TO idx_kapi_folders_updated;
ALTER INDEX kapi.kapi_definitions_unique_handle RENAME TO kapi_folders_unique_handle;
ALTER TABLE kapi.folders
  RENAME CONSTRAINT definitions_collection_id_fkey TO folders_collection_id_fkey;

-- Step 5: rename FK columns on requests + runs to point at the new name.
ALTER TABLE kapi.requests RENAME COLUMN definition_id TO folder_id;
ALTER INDEX kapi.idx_kapi_requests_definition RENAME TO idx_kapi_requests_folder;
ALTER INDEX kapi.idx_kapi_requests_def_order RENAME TO idx_kapi_requests_folder_order;
ALTER TABLE kapi.requests
  RENAME CONSTRAINT requests_definition_id_fkey TO requests_folder_id_fkey;

ALTER TABLE kapi.runs RENAME COLUMN definition_id TO folder_id;
ALTER INDEX kapi.idx_kapi_runs_definition RENAME TO idx_kapi_runs_folder;
ALTER TABLE kapi.runs
  RENAME CONSTRAINT runs_definition_id_fkey TO runs_folder_id_fkey;

-- DOWN

-- Reverse Step 5: runs + requests FK columns + indexes + constraints.
ALTER TABLE kapi.runs
  RENAME CONSTRAINT runs_folder_id_fkey TO runs_definition_id_fkey;
ALTER INDEX kapi.idx_kapi_runs_folder RENAME TO idx_kapi_runs_definition;
ALTER TABLE kapi.runs RENAME COLUMN folder_id TO definition_id;

ALTER TABLE kapi.requests
  RENAME CONSTRAINT requests_folder_id_fkey TO requests_definition_id_fkey;
ALTER INDEX kapi.idx_kapi_requests_folder_order RENAME TO idx_kapi_requests_def_order;
ALTER INDEX kapi.idx_kapi_requests_folder RENAME TO idx_kapi_requests_definition;
ALTER TABLE kapi.requests RENAME COLUMN folder_id TO definition_id;

-- Reverse Step 4: folders table back to definitions.
-- The constraint rename is conditional so rollback works whether or not
-- the up was applied with the constraint rename included.
DO $rb$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE n.nspname = 'kapi' AND cl.relname = 'folders'
      AND c.conname = 'folders_collection_id_fkey') THEN
    ALTER TABLE kapi.folders
      RENAME CONSTRAINT folders_collection_id_fkey TO definitions_collection_id_fkey;
  END IF;
END $rb$;
ALTER INDEX kapi.kapi_folders_unique_handle RENAME TO kapi_definitions_unique_handle;
ALTER INDEX kapi.idx_kapi_folders_updated RENAME TO idx_kapi_definitions_updated;
ALTER INDEX kapi.idx_kapi_folders_collection RENAME TO idx_kapi_definitions_collection;
ALTER INDEX kapi.folders_pkey RENAME TO definitions_pkey;
ALTER TABLE kapi.folders RENAME TO definitions;

-- Reverse Step 3 + Step 2: subfolders back to request_folders.
ALTER TABLE kapi.subfolders
  RENAME CONSTRAINT subfolders_parent_id_fkey TO request_folders_parent_id_fkey;
ALTER TABLE kapi.subfolders
  RENAME CONSTRAINT subfolders_folder_id_fkey TO request_folders_definition_id_fkey;
ALTER INDEX kapi.idx_kapi_subfolders_parent RENAME TO idx_kapi_request_folders_parent;
ALTER INDEX kapi.idx_kapi_subfolders_folder RENAME TO idx_kapi_request_folders_definition;
ALTER INDEX kapi.subfolders_pkey RENAME TO request_folders_pkey;
ALTER TABLE kapi.subfolders RENAME COLUMN folder_id TO definition_id;
ALTER TABLE kapi.subfolders RENAME TO request_folders;

-- Reverse Step 1: rename subfolder_id back to folder_id on requests.
ALTER TABLE kapi.requests
  RENAME CONSTRAINT requests_subfolder_id_fkey TO requests_folder_id_fkey;
ALTER INDEX kapi.idx_kapi_requests_subfolder RENAME TO idx_kapi_requests_folder;
ALTER TABLE kapi.requests RENAME COLUMN subfolder_id TO folder_id;
