import KhefVoiceCore
import SwiftUI

/// The reply history region: header, capacity meter, and the rows.
///
/// Fills whatever height the composer leaves and scrolls internally. The
/// composer never scrolls, so the panel always shows what state it is in even
/// when the history is long.
struct ReplyHistoryList: View {
    let history: ReplyHistory
    let playback: VoicePanelViewModel.Playback?
    let isMuted: Bool
    let now: Date

    let onPlay: (VoiceReply) -> Void
    let onPause: () -> Void
    let onResume: () -> Void
    let onDelete: (String) -> Void
    let onUndo: () -> Void
    let onPlayUnheard: () -> Void

    @State private var expandedIDs: Set<String> = []

    private var unheardCount: Int { history.unheard.count }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            list
        }
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 8) {
            Text("REPLIES")
                .font(.system(size: 11, weight: .semibold))
                .tracking(0.55)
                .foregroundStyle(Color(hex: 0x9A9A9A))

            capacityMeter

            Text("\(history.entries.count) of \(ReplyHistory.capacity)")
                .font(.system(size: 11).monospacedDigit())
                .foregroundStyle(Theme.Palette.textTertiary)

            Spacer()

            if unheardCount > 0 {
                playUnheardPill
            }
        }
        .frame(height: 26)
    }

    /// Five slots, coloured by what occupies each position.
    ///
    /// Shows at a glance that the history is bounded — five marks that fill up
    /// rather than a list that scrolls forever.
    private var capacityMeter: some View {
        HStack(spacing: 3) {
            ForEach(0..<ReplyHistory.capacity, id: \.self) { index in
                RoundedRectangle(cornerRadius: 2)
                    .fill(slotColor(at: index))
                    .frame(width: 10, height: 4)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "\(history.entries.count) of \(ReplyHistory.capacity) reply slots used, \(unheardCount) unheard"
        )
    }

    private func slotColor(at index: Int) -> Color {
        guard index < history.entries.count else { return Theme.Palette.meterEmpty }
        return history.entries[index].isHeard ? Theme.Palette.meterHeard : Theme.Palette.unheard
    }

    private var playUnheardPill: some View {
        Button(action: onPlayUnheard) {
            HStack(spacing: 5) {
                Image(systemName: "play.fill").font(.system(size: 9))
                Text("Play unheard \u{00B7} \(unheardCount)")
                    .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(Theme.Palette.pillText)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Theme.Palette.pillBg, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.Palette.pillBorder, lineWidth: 1))
        }
        .buttonStyle(.plain)
        // Muting suppresses audio, so the action would do nothing.
        .disabled(isMuted)
        .opacity(isMuted ? 0.4 : 1)
        .help(isMuted ? "Unmute to play replies" : "Play every unheard reply, oldest first")
        .accessibilityLabel("Play \(unheardCount) unheard replies")
    }

    // MARK: - List

    private var list: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                if history.isEmpty {
                    emptyState
                } else {
                    ForEach(history.entries) { entry in
                        ReplyRow(
                            entry: entry,
                            playback: playback,
                            isExpanded: expandedIDs.contains(entry.id),
                            now: now,
                            onPlay: { onPlay(entry.reply) },
                            onPause: onPause,
                            onResume: onResume,
                            onDelete: { onDelete(entry.id) },
                            onUndo: onUndo,
                            onToggleExpanded: { toggleExpanded(entry.id) }
                        )
                        Divider().overlay(Theme.Palette.borderCard)
                    }
                }

                footer
            }
        }
        // Hidden, not just auto-hiding: with a mouse attached (or "Show scroll
        // bars: Always") macOS draws permanent scroller tracks that clash with
        // the panel. Wheel and trackpad scrolling still work.
        .scrollIndicators(.never)
        .background(Theme.Palette.list)
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.list))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.Radius.list)
                .strokeBorder(Theme.Palette.borderCard, lineWidth: 1)
        )
        .frame(maxHeight: .infinity)
    }

    private var emptyState: some View {
        VStack(spacing: 4) {
            Text("No replies")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color(hex: 0xCFCFCF))
            Text("Replies from your sessions appear here.")
                .font(.system(size: 12))
                .foregroundStyle(Color(hex: 0x8F8F8F))
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
    }

    /// States the bound explicitly. "Up to", not "the most recent" — eviction
    /// prefers replies already heard, so the set is not strictly chronological.
    private var footer: some View {
        Text("Keeps up to \(ReplyHistory.capacity) replies")
            .font(.system(size: 11))
            .foregroundStyle(Theme.Palette.textTertiary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
    }

    private func toggleExpanded(_ id: String) {
        if expandedIDs.contains(id) {
            expandedIDs.remove(id)
        } else {
            expandedIDs.insert(id)
        }
    }
}
