#!/usr/bin/env bash
# Install khef shell helpers into the user's shell profile. Sourcing `khef.sh`
# brings in the assistant-agnostic helpers (kfr, kf, kv, clearname, kcr) and
# transitively the assistant-specific siblings (claude.sh → cr, codex.sh → cdr,
# codeks500, codeks1m)
# when present.
#
# Idempotent — safe to run multiple times.
#
# With no argument, installs into every shell profile that already exists
# (currently ~/.zshrc and ~/.bash_profile). Pass an explicit path to target a
# single file (and create it if needed).
#
# Usage:
#   bash lib/shell/install.sh              # auto-detect, install into existing profiles
#   bash lib/shell/install.sh <file>       # install to a specific file (creates if missing)
#   npm run shell:install

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_FILE="$SCRIPT_DIR/khef.sh"
LEGACY_FILE="$SCRIPT_DIR/claude.sh"

source_line="source '$SOURCE_FILE'"

install_into() {
  local profile="$1"
  local create_if_missing="${2:-0}"

  if [ ! -f "$profile" ]; then
    if [ "$create_if_missing" != "1" ]; then
      echo "khef shell helpers: skipping $profile (does not exist)"
      return 0
    fi
    mkdir -p "$(dirname "$profile")"
  fi

  # Migrate legacy source-line (pointed at claude.sh) to khef.sh so existing
  # installs pick up the new layout on next `bash lib/shell/install.sh`.
  if grep -qF "$LEGACY_FILE" "$profile" 2>/dev/null && ! grep -qF "$SOURCE_FILE" "$profile" 2>/dev/null; then
    # Replace the legacy source line in-place. macOS sed requires -i ''.
    if [[ "$OSTYPE" == "darwin"* ]]; then
      sed -i '' "s|source ['\"]\\{0,1\\}$LEGACY_FILE['\"]\\{0,1\\}|$source_line|" "$profile"
    else
      sed -i "s|source ['\"]\\{0,1\\}$LEGACY_FILE['\"]\\{0,1\\}|$source_line|" "$profile"
    fi
    echo "khef shell helpers: migrated legacy claude.sh source line in $profile → khef.sh"
    echo "  Run 'source $profile' or open a new terminal to activate."
    return 0
  fi

  # Already installed and pointing at khef.sh
  if grep -qF "$SOURCE_FILE" "$profile" 2>/dev/null; then
    echo "khef shell helpers: already installed in $profile"
    return 0
  fi

  echo "" >> "$profile"
  echo "# khef shell helpers (kfr, kf, kv, kcr, clearname, cr, cdr, codeks500, codeks1m)" >> "$profile"
  echo "$source_line" >> "$profile"
  echo "khef shell helpers: installed in $profile"
  echo "  Run 'source $profile' or open a new terminal to activate."
}

# Explicit-file override — single target, create if missing.
if [ -n "${1:-}" ]; then
  install_into "$1" 1
  exit 0
fi

# Auto-detect: install into every shell profile that already exists.
installed_any=0
for profile in "$HOME/.zshrc" "$HOME/.bash_profile"; do
  if [ -f "$profile" ]; then
    install_into "$profile" 0
    installed_any=1
  fi
done

if [ "$installed_any" -eq 0 ]; then
  # No existing profiles — fall back to the shell-matched default and create it.
  profile="$HOME/.bash_profile"
  [[ "$(basename "${SHELL:-bash}")" == "zsh" ]] && profile="$HOME/.zshrc"
  echo "khef shell helpers: no existing shell profile found; creating $profile"
  install_into "$profile" 1
fi
