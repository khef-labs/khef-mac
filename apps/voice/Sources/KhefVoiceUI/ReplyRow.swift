import KhefVoiceCore
import SwiftUI

/// One reply in the history list.
///
/// Five variants, all driven by the entry plus whether it is the one currently
/// playing: heard, unheard, playing, paused, and awaiting-undo. The undo strip
/// replaces the row in place rather than removing it, so the list does not
/// reflow while the user decides.
struct ReplyRow: View {
    let entry: ReplyHistory.Entry
    /// Non-nil when this row is the one the synthesizer owns.
    let playback: VoicePanelViewModel.Playback?
    let isExpanded: Bool
    let now: Date

    let onPlay: () -> Void
    let onPause: () -> Void
    let onResume: () -> Void
    let onDelete: () -> Void
    let onUndo: () -> Void
    let onToggleExpanded: () -> Void

    @State private var isHovering = false

    private var isDeleteVisible: Bool { isHovering || isExpanded }
    private var isCurrent: Bool { playback?.replyID == entry.id }
    private var isPaused: Bool { isCurrent && playback?.isPaused == true }
    private var isPlaying: Bool { isCurrent && playback?.isPaused == false }

    var body: some View {
        if entry.isPendingDeletion {
            undoStrip
        } else {
            row
        }
    }

    // MARK: - The reply

    private var row: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 0) {
                playButton
                    .padding(.trailing, 10)

                VStack(alignment: .leading, spacing: 2) {
                    nameLine
                    secondLine
                }

                Spacer(minLength: 6)

                // Delete stays hidden until the row is hovered or expanded, so
                // a list of five replies is not five destructive buttons.
                // `opacity(0)` alone leaves the button clickable and visible
                // to VoiceOver — an invisible destructive control next to the
                // expand chevron. Hit testing and accessibility go with it.
                deleteButton
                    .opacity(isDeleteVisible ? 1 : 0)
                    .allowsHitTesting(isDeleteVisible)
                    .accessibilityHidden(!isDeleteVisible)

                expandButton
            }

            body(indent: 40)
        }
        .padding(.init(top: 9, leading: 10, bottom: 11, trailing: 8))
        .background(rowBackground)
        .overlay(alignment: .bottom) { progressBar }
        .contentShape(Rectangle())
        .onHover { isHovering = $0 }
        .contextMenu {
            // Same three-way dispatch as the row button. Treating every
            // non-playing state as Play meant the menu RESTARTED a paused
            // reply from zero instead of resuming it.
            Button(playHelp) {
                if isPlaying { onPause() } else if isPaused { onResume() } else { onPlay() }
            }
            Button("Copy") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(entry.reply.content, forType: .string)
            }
            Divider()
            Button("Delete", role: .destructive) { onDelete() }
        }
    }

    private var playButton: some View {
        Button {
            if isPlaying { onPause() } else if isPaused { onResume() } else { onPlay() }
        } label: {
            Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(playForeground)
                .frame(width: 30, height: 30)
                .background(Circle().fill(playBackground))
                .overlay(Circle().strokeBorder(playBorder, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help(playHelp)
        .accessibilityLabel(playHelp)
    }

    private var nameLine: some View {
        HStack(spacing: 6) {
            if !entry.isHeard {
                Circle()
                    .fill(Theme.Palette.unheard)
                    .frame(width: 7, height: 7)
                    .accessibilityLabel("Unheard")
            }
            Text(entry.reply.displayTarget)
                .font(.system(size: 13, weight: entry.isHeard ? .medium : .semibold))
                .foregroundStyle(Theme.Palette.textPrimary)
            if let received = entry.reply.receivedAt {
                Text(RelativeTime.short(since: received, now: now))
                    .font(.system(size: 11.5).monospacedDigit())
                    .foregroundStyle(Theme.Palette.textTertiary)
            }
        }
    }

    @ViewBuilder
    private var secondLine: some View {
        if isCurrent {
            Text(isPaused ? "Paused" : "Speaking")
                .font(.system(size: 11).monospacedDigit())
                .foregroundStyle(Theme.Palette.speakText)
        } else if let reason = entry.unheardReason {
            HStack(spacing: 4) {
                Image(systemName: reason == .muted ? "speaker.slash.fill" : "mic.fill")
                    .font(.system(size: 11))
                Text(reason == .muted
                     ? "Unheard \u{00B7} arrived while muted"
                     : "Unheard \u{00B7} arrived while recording")
                    .font(.system(size: 11))
            }
            .foregroundStyle(Theme.Palette.unheardText)
        }
    }

    private var deleteButton: some View {
        Button(action: onDelete) {
            Image(systemName: "xmark")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(Theme.Palette.textSecondary)
                .frame(width: 24, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Delete this reply")
        .accessibilityLabel("Delete reply from \(entry.reply.displayTarget)")
    }

    @ViewBuilder
    private var expandButton: some View {
        if isExpandable {
            Button(action: onToggleExpanded) {
                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(Theme.Palette.textSecondary)
                    .frame(width: 24, height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: Theme.Radius.smallButton)
                            .fill(Theme.Palette.control)
                    )
            }
            .buttonStyle(.plain)
            .help(isExpanded ? "Show less" : "Show the whole reply")
            .accessibilityLabel(isExpanded ? "Collapse reply" : "Expand reply")
        } else {
            // Reserve the width so rows with and without the control still line
            // up down the list.
            Color.clear.frame(width: 24, height: 24)
        }
    }

    private func body(indent: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(spokenText)
                .font(.system(size: 12.5))
                .lineSpacing(isExpanded ? 5.5 : 4.5)
                .foregroundStyle(bodyColor)
                .lineLimit(isExpanded ? nil : 2)
                .fixedSize(horizontal: false, vertical: true)

            if isExpanded {
                HStack(spacing: 10) {
                    Text("\(entry.reply.content.count) characters")
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(Theme.Palette.textTertiary)
                    Button("Copy") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(entry.reply.content, forType: .string)
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.Palette.textSecondary)
                }
            }
        }
        .padding(.leading, indent)
        .padding(.top, 6)
    }

    @ViewBuilder
    private var progressBar: some View {
        if isCurrent, let progress = playback?.progress {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(Theme.Palette.track)
                    Rectangle()
                        .fill(isPaused ? Theme.Palette.pausedFill : Theme.Palette.speak)
                        .frame(width: geo.size.width * progress)
                }
            }
            .frame(height: 2)
        }
    }

    // MARK: - Awaiting undo

    private var undoStrip: some View {
        HStack(spacing: 8) {
            Image(systemName: "trash")
                .font(.system(size: 13))
                .foregroundStyle(Theme.Palette.textSecondary)
            Text("Reply from \(entry.reply.displayTarget) deleted")
                .font(.system(size: 12))
                .foregroundStyle(Theme.Palette.heardBody)
            Spacer()
            Button("Undo", action: onUndo)
                .buttonStyle(.plain)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Theme.Palette.textPrimary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.Radius.smallButton)
                        .strokeBorder(Color(hex: 0x474747), lineWidth: 1)
                )
        }
        .padding(.horizontal, 10)
        .frame(height: 40)
        .background(Theme.Palette.quote)
    }

    // MARK: - Derived presentation

    /// The prepared text, not the raw markdown.
    ///
    /// This is what the synthesizer is given, so a progress highlight driven by
    /// its speech ranges cannot desync from what the row shows. The raw content
    /// is still what Copy puts on the pasteboard.
    private var spokenText: String {
        SpeechText.prepare(entry.reply.content)
    }

    private var isExpandable: Bool { spokenText.count > 140 }

    private var bodyColor: Color {
        if isCurrent { return Color(hex: 0xD8D8D8) }
        return entry.isHeard ? Theme.Palette.heardBody : Color(hex: 0xDCDCDC)
    }

    private var rowBackground: Color {
        if isPlaying { return Theme.Palette.rowPlaying }
        if isPaused { return Theme.Palette.rowPaused }
        return isHovering ? Theme.Palette.rowHover : .clear
    }

    private var playForeground: Color {
        if isPlaying { return Theme.Palette.speakGlyph }
        if isPaused { return Theme.Palette.pausedPlayFg }
        return entry.isHeard ? Color(hex: 0xD6D6D6) : Theme.Palette.unheardPlayFg
    }

    private var playBackground: Color {
        if isPlaying { return Theme.Palette.speak }
        if isPaused { return Theme.Palette.pausedPlayBg }
        return entry.isHeard ? Color(hex: 0x2B2B2B) : Theme.Palette.unheardPlayBg
    }

    private var playBorder: Color {
        if isPlaying { return .clear }
        if isPaused { return Theme.Palette.speak }
        return entry.isHeard ? Color(hex: 0x3A3A3A) : Theme.Palette.unheardPlayBorder
    }

    private var playHelp: String {
        if isPlaying { return "Pause" }
        if isPaused { return "Resume" }
        return entry.isHeard ? "Play again" : "Play this reply"
    }
}
