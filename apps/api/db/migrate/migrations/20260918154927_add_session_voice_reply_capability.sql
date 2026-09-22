-- Migration: Add per-session voice_reply runtime capability
--
-- Khef Voice decides whether a target can speak a reply back. Until now the
-- Swift client inferred that from the provider name (`assistant.handle ==
-- "claude-code"`), which was wrong in both directions: Codex 0.154.0 ships the
-- same UserPromptSubmit/Stop hooks Khef already uses, and a Claude session whose
-- hooks are absent, malformed, or untrusted cannot reply either. A provider name
-- says nothing about whether a hook will actually run.
--
-- The authority is therefore a LIVE, SESSION-SCOPED READINESS PROOF, renewed
-- while the machinery is verifiably in place. Not quite the same as "a hook
-- fired": on Claude the proof begins with actual SessionStart execution, but on
-- Codex it comes from the live parser/trust preflight, because waiting for a
-- first UserPromptSubmit would deadlock — the Voice client refuses to send the
-- marked prompt while the capability is absent.
--
-- Two columns rather than one, because the capability must lapse independently
-- of the session:
--
--   voice_reply_version  which contract the reporting hook implements. An INT
--                        rather than a boolean so a later signal change can be
--                        distinguished from "supported", and so an old installed
--                        hook is not mistaken for a current one.
--   voice_reply_seen_at  when a hook last reported. Freshness is judged against
--                        THIS, not `last_seen_at`: a session keeps heartbeating
--                        from the UserPromptSubmit hook whether or not the voice
--                        hooks are installed, so reusing session liveness would
--                        keep advertising replies that can never arrive after
--                        someone removes the hook. Separate clocks let the
--                        capability expire while the session stays healthy.
--
-- Nullable and defaulted to nothing: every existing session predates the
-- reporting hook and correctly reads as "no capability" until one runs. That is
-- the fail-closed default the design requires — a session is assumed unable to
-- reply until it proves otherwise.

-- UP

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS voice_reply_version INT NULL,
  ADD COLUMN IF NOT EXISTS voice_reply_seen_at TIMESTAMPTZ NULL;

COMMENT ON COLUMN sessions.voice_reply_version IS
  'Voice-reply contract version last advertised by this session''s hooks. NULL = never reported. Read together with voice_reply_seen_at; a version alone does not mean the capability is currently live.';

COMMENT ON COLUMN sessions.voice_reply_seen_at IS
  'When this session''s hooks last advertised voice-reply support. Deliberately separate from last_seen_at so the capability lapses when the hook stops running, even while the session keeps heartbeating.';

-- No index. Freshness is computed in application code AFTER the active-session
-- rows are selected, so nothing filters or orders by voice_reply_seen_at — an
-- index here would cost on every session write and serve no query plan. Add one
-- only alongside a query that actually needs it.

-- DOWN

DROP INDEX IF EXISTS idx_sessions_voice_reply;

ALTER TABLE sessions
  DROP COLUMN IF EXISTS voice_reply_seen_at,
  DROP COLUMN IF EXISTS voice_reply_version;
