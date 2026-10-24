---
key: session-summary
name: Session Summary
description: Summarize a synced session transcript using map-reduce for large sessions
is_system: true
inputs:
  - type: prompt
    required: true
    description: Synthesis prompt for the final summary
    example: "Summarize the key decisions, action items, and technical context from this session"
  - type: transcript
    required: true
    description: Session transcript content
  - type: chunk_prompt
    required: true
    description: Prompt for summarizing individual chunks
    example: "Summarize this segment of the session, focusing on decisions and outcomes"
  - type: existing_summary
    required: false
    description: Previous summary for incremental updates
steps:
  - key: summarize
    name: Summarize Transcript
    step_type: map_reduce
    prompt_handle: summarize-session
    input_source: job_input
    input_config:
      input_type: transcript
    timeout_ms: 12000000
    config:
      chunk_size: 50000
      threshold: 100000
      batch_prompt_handle: summarize-session-chunk
      single_prompt_handle: summarize-session-single
      update_prompt_handle: update-session-summary
      include_generated_at: true
      include_session_nickname: true
      validate_session_summary: true
      merge_template: "## Segment {{index}}\n\n{{output}}"
      synthesis_timeout_ms: 12000000
  - key: verify
    name: Verify Summary Against Transcript
    step_type: prompt
    prompt_handle: verify-session-summary
    input_source: template
    input_config:
      template: "<previous_summary>\n{{job_input.existing_summary}}\n</previous_summary>\n\n<transcript>\n{{job_input.transcript}}\n</transcript>\n\n<draft_summary>\n{{step.summarize}}\n</draft_summary>"
    timeout_ms: 1800000
    config:
      # Fact-checking needs the whole transcript and the draft in one call.
      # Above this many input characters (transcript + draft + previous summary)
      # the step is skipped and the summarize output passes through unchanged.
      max_input_chars: 150000
      passthrough_step: summarize
---
