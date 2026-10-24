import Combine
import KhefVoiceCore
import SwiftUI

struct VoicePanelView: View {
    @ObservedObject var viewModel: VoicePanelViewModel

    /// Drives the relative timestamps ("3m ago") without each row owning a
    /// timer. Thirty seconds is finer than the labels change.
    @State private var now = Date()
    private let tick = Timer.publish(every: 30, on: .main, in: .common).autoconnect()

    var body: some View {
        ZStack(alignment: .top) {
            RoundedRectangle(cornerRadius: Theme.Radius.window, style: .continuous)
                .fill(Theme.Palette.window)
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.Radius.window, style: .continuous)
                        .strokeBorder(Theme.Palette.borderControl, lineWidth: 1)
                )

            VStack(alignment: .leading, spacing: 0) {
                titleBar
                targetsRow.padding(.horizontal, 12)

                // Inline rather than an NSPopover: the panel is a BORDERLESS
                // NSPanel, and SwiftUI anchors `.popover` to a titled window —
                // on this window it simply never appears, which is what hid
                // every session behind the + button.
                // Always visible, as it was before the redesign. Every attempt
                // to hide it behind a control produced a worse bug: a toggle
                // that could not be clicked, then a condition that closed the
                // list on first selection. Choosing who a prompt goes to is the
                // panel's primary job, so the list is simply part of the panel.
                Spacer().frame(height: 6)
                SessionPicker(viewModel: viewModel)
                    .padding(.horizontal, 12)

                Spacer().frame(height: 6)
                ComposerCard(viewModel: viewModel).padding(.horizontal, 12)

                // Everything about replies — waiting for one, hearing one —
                // sits between the composer and the list it describes.
                if PlaybackBar.isRelevant(viewModel) {
                    Spacer().frame(height: 8)
                    PlaybackBar(viewModel: viewModel).padding(.horizontal, 12)
                }

                Spacer().frame(height: 12)

                ReplyHistoryList(
                    history: viewModel.history,
                    playback: viewModel.playback,
                    isMuted: viewModel.isMuted,
                    now: now,
                    onPlay: { viewModel.replay($0) },
                    onPause: viewModel.pausePlayback,
                    onResume: viewModel.resumePlayback,
                    onDelete: { viewModel.deleteReply(id: $0) },
                    onUndo: viewModel.undoDelete,
                    onPlayUnheard: viewModel.playUnheard
                )
                .padding(.horizontal, 12)

                if let error = viewModel.errorMessage {
                    Text(error)
                        .font(.system(size: 11))
                        .foregroundStyle(.red)
                        .lineLimit(2)
                        .padding(.horizontal, 12)
                        .padding(.top, 6)
                }

                Spacer().frame(height: 12)
            }
        }
        .frame(minWidth: 400, minHeight: 720)
        .background(Color.black.opacity(0.001))
        .onReceive(tick) { now = $0 }
        .task { viewModel.onAppear() }
    }

    // MARK: - Title bar

    private var titleBar: some View {
        HStack {
            Spacer()
            Capsule().fill(dragHandleTint).frame(width: 40, height: 4)
            Spacer()
            Button { NSApp.terminate(nil) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(Theme.Palette.textTertiary)
                    .frame(width: 20, height: 20)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Close")
        }
        .padding(.top, 8)
        .padding(.trailing, 8)
        .frame(height: 24)
        // This strip and the "TO" row below it are the window's grab area,
        // handled by `FocusableBorderlessWindow.sendEvent`; a change to either
        // height must be matched in its `dragAreaHeight`.
    }

    /// Tinted with the current state, so the panel reads at a glance from
    /// across the screen — the case this app is actually used in.
    private var dragHandleTint: Color {
        switch viewModel.state {
        case .idle: return Color(hex: 0x4A4A4A)
        case .recording: return Theme.Palette.record
        case .review: return Color(hex: 0xA0A0A0)
        case .sent: return Theme.Palette.active
        case .awaiting: return Theme.Palette.awaitingHandle
        case .playing: return Theme.Palette.speak
        }
    }

    // MARK: - Targets

    private var targetsRow: some View {
        HStack(spacing: 6) {
            Text("TO")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Color(hex: 0x9A9A9A))
                .frame(width: 22, alignment: .leading)

            // Capped: at 400pt a handful of chips would push Mute off the row,
            // and Mute must be reachable while a reply is speaking. Overflow
            // collapses to a count rather than wrapping, since the full list is
            // always visible below anyway.
            ForEach(selectedSessions.prefix(3)) { session in
                TargetChip(
                    session: session,
                    isWaiting: viewModel.isAwaitingReply(from: session.displayName)
                ) {
                    viewModel.selectSession(session)
                }
            }

            if selectedSessions.count > 3 {
                Text("+\(selectedSessions.count - 3)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Theme.Palette.chipText)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Theme.Palette.chipBg, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.Palette.chipBorder, lineWidth: 1))
                    .help("\(selectedSessions.count) sessions selected")
            }

            Spacer()
            muteButton
        }
        .frame(height: 32)
    }

    /// Sessions to show as chips, deduplicated.
    ///
    /// `selectedTargets` holds nicknames when a session has one and ids when it
    /// does not, so the SAME session can be selected under both keys — select
    /// it before its nickname arrives, again after, and there are two entries.
    /// Matching sessions against the key set collapses those to one chip, and
    /// silently drops keys whose session is no longer active, which is the
    /// behaviour we want: a chip for a session that is gone is not useful.
    private var selectedSessions: [ActiveSession] {
        var seen: Set<String> = []
        return viewModel.sessions.filter { session in
            let matches = viewModel.selectedTargets.contains(session.nickname ?? "")
                || viewModel.selectedTargets.contains(session.id)
            guard matches, !seen.contains(session.id) else { return false }
            seen.insert(session.id)
            return true
        }
    }

    /// Silences spoken replies. Always visible, because the moment you want it
    /// is while something is already talking.
    ///
    /// The label states the STATE you are in ("Muted"), not the action a press
    /// performs, so the panel can be read without pressing anything.
    private var muteButton: some View {
        Button(action: viewModel.toggleMute) {
            HStack(spacing: 5) {
                Image(systemName: viewModel.isMuted ? "speaker.slash.fill" : "speaker.wave.2.fill")
                    .font(.system(size: 11, weight: .semibold))
                Text(viewModel.isMuted ? "Muted" : "Mute")
                    .font(.system(size: 11, weight: .semibold))
            }
            .foregroundStyle(viewModel.isMuted ? Theme.Palette.mutedText : Color.white.opacity(0.75))
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                viewModel.isMuted ? Theme.Palette.mutedBg : Color.white.opacity(0.06),
                in: Capsule()
            )
            .overlay(
                Capsule().strokeBorder(
                    viewModel.isMuted ? Theme.Palette.mutedBorder : Color.clear,
                    lineWidth: 1
                )
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .help(viewModel.isMuted ? "Unmute spoken replies" : "Mute spoken replies")
        .accessibilityLabel(viewModel.isMuted ? "Unmute spoken replies" : "Mute spoken replies")
    }
}

// MARK: - Target chip

private struct TargetChip: View {
    let session: ActiveSession
    /// True while this session has not answered the last send.
    let isWaiting: Bool
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 5) {
                if isWaiting {
                    ProgressView().controlSize(.mini).scaleEffect(0.5).frame(width: 9, height: 9)
                } else {
                    Circle()
                        .fill(session.isActive ? Theme.Palette.active : Color(hex: 0x6A6A6A))
                        .frame(width: 6, height: 6)
                }
                Text(session.displayName).font(.system(size: 12, weight: .medium))
                if session.noVoiceReplyNote != nil {
                    Image(systemName: "speaker.slash.fill")
                        .font(.system(size: 9))
                        .foregroundStyle(Theme.Palette.cantSpeak)
                }
            }
            .foregroundStyle(Theme.Palette.chipText)
            .padding(.horizontal, 9)
            .padding(.vertical, 3)
            .background(Theme.Palette.chipBg, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.Palette.chipBorder, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help(session.noVoiceReplyNote ?? "Remove \(session.displayName)")
    }
}

// MARK: - Session picker

/// The picker, shown only while choosing targets.
///
/// This is what makes the reply history fit: the old picker was a PERMANENT
/// region occupying roughly 280pt of a 720pt panel, while being needed only
/// when changing who a prompt goes to. Collapsing it by default reclaims that
/// space without removing the capability.
private struct SessionPicker: View {
    @ObservedObject var viewModel: VoicePanelViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.Palette.textTertiary)
                TextField("Filter sessions\u{2026}", text: $viewModel.sessionSearch)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                    // Escape clears the filter, matching the Clear button.
                    .onExitCommand { viewModel.sessionSearch = "" }
                if !viewModel.sessionSearch.isEmpty {
                    Button { viewModel.sessionSearch = "" } label: {
                        Text("Clear")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Theme.Palette.textTertiary)
                            .padding(.horizontal, 6)
                            .frame(height: 20)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Clear the session filter (Esc)")
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(
                Theme.Palette.sunken,
                in: RoundedRectangle(cornerRadius: Theme.Radius.smallButton)
            )

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(viewModel.filteredSessionGroups) { group in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(group.name.uppercased())
                                .font(.system(size: 10.5, weight: .bold))
                                .foregroundStyle(Theme.Palette.heardBody)
                            FlowLayout(spacing: 5) {
                                ForEach(group.sessions) { session in
                                    SessionChip(
                                        title: session.displayName,
                                        isSelected: isSelected(session),
                                        isActive: session.isActive,
                                        khefURL: URL(
                                            string: "http://localhost:5174/sessions/\(session.id)"
                                        ),
                                        noVoiceReplyNote: session.noVoiceReplyNote
                                    ) {
                                        viewModel.selectSession(session)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // Same as the reply list: no permanent scroller track with a mouse.
            .scrollIndicators(.never)
            // The MINIMUM is load-bearing. `ReplyHistoryList` below takes
            // flexible space, so without a floor this ScrollView collapses to
            // zero and the picker renders empty — every session hidden behind a
            // control that looks broken. Dropping it in the rewrite is exactly
            // what did that.
            .frame(minHeight: 120, maxHeight: 300)

        }
        .padding(10)
        .background(
            Color(hex: 0x262626),
            in: RoundedRectangle(cornerRadius: Theme.Radius.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Theme.Radius.card)
                .strokeBorder(Color(hex: 0x3E3E3E), lineWidth: 1)
        )
    }

    private func isSelected(_ session: ActiveSession) -> Bool {
        viewModel.selectedTargets.contains(session.nickname ?? "")
            || viewModel.selectedTargets.contains(session.id)
    }
}
