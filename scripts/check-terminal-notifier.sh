#!/usr/bin/env bash
# Check for terminal-notifier (macOS). Used by the server-side advisory OS banner
# (session_context_threshold "summarize before /compact"). When present, khef
# posts a clean native notification through it; when absent, it falls back to the
# iTerm OSC 9 path (works, but iTerm prefixes the pane title). Called as part of
# `npm run install:all` (so both `npm run setup` and `npm run refresh` cover it).
#
# macOS-only tool: on other platforms this is a no-op. Never fails the install —
# the feature degrades gracefully without it.

# Not macOS → nothing to do (terminal-notifier is macOS-only).
if [[ "$(uname -s)" != "Darwin" ]]; then
  exit 0
fi

if command -v terminal-notifier &>/dev/null; then
  echo "terminal-notifier found ($(command -v terminal-notifier))"
  exit 0
fi

# Missing. If Homebrew is available, install it (the advisory desktop banner is
# the reason this is in the setup flow). Otherwise just print a hint.
if command -v brew &>/dev/null; then
  echo "terminal-notifier not found — installing via Homebrew (clean desktop notifications for the summarize advisory)..."
  if brew install terminal-notifier; then
    echo "terminal-notifier installed."
  else
    echo "  terminal-notifier install failed — khef will fall back to iTerm OSC notifications."
    echo "  You can retry later with: brew install terminal-notifier"
  fi
  exit 0
fi

echo ""
echo "  terminal-notifier is not installed (optional, macOS)."
echo "  khef uses it for clean native desktop notifications on the"
echo "  'summarize before /compact' advisory. Without it, khef falls back to"
echo "  iTerm's OSC notification (functional, but iTerm prefixes the pane title)."
echo ""
echo "  Install with:"
echo "    brew install terminal-notifier"
echo ""
echo "  After installing, allow notifications for it when macOS prompts, and set"
echo "  System Settings > Notifications > terminal-notifier to 'Alerts' if you"
echo "  want the advisory to stay on screen until dismissed."
echo ""

# Optional — never fail the install.
exit 0
