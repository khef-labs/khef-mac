on run argv
    if (count of argv) is not 3 then error "Expected terminal ID, nickname, and session ID"
    set targetId to item 1 of argv
    set nick to item 2 of argv
    set sessionId to item 3 of argv
    if (length of sessionId) < 8 then error "Session ID is too short"
    set badgeText to nick & " (" & (text 1 thru 8 of sessionId) & ")"

    tell application "iTerm2"
        repeat with w in windows
            repeat with t in tabs of w
                repeat with s in sessions of t
                    if id of s is targetId then
                        tell s to set variable named "user.khef_nickname" to nick
                        tell s to set variable named "user.khef_badge" to badgeText
                        tell s to set variable named "user.claude_nickname" to nick
                        tell s to set variable named "user.claude_badge" to badgeText
                        tell s to set variable named "user.codex_nickname" to nick
                        tell s to set variable named "user.codex_badge" to badgeText
                        return "ok"
                    end if
                end repeat
            end repeat
        end repeat
    end tell
    error "iTerm session not found"
end run
