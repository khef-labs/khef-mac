import KhefVoiceCore
import SwiftUI

/// Everything about REPLIES: waiting for one, and hearing one.
///
/// Both lived in the composer, which mixed two unrelated activities — what you
/// are dictating versus what is coming back. Waiting for a reply says nothing
/// about the prompt in the box, and "Waiting for replies" sat directly above
/// "Tap to record", which contradicted it.
///
/// Sits between the composer and the reply list, beside what it describes.
struct PlaybackBar: View {
    @ObservedObject var viewModel: VoicePanelViewModel

    private var isPaused: Bool { viewModel.playback?.isPaused == true }
    private var isPlaying: Bool { viewModel.playback != nil }
    private var isWaiting: Bool { viewModel.canCancelWait || viewModel.isCancellingWait }

    /// Shown whenever there is reply activity of either kind.
    static func isRelevant(_ viewModel: VoicePanelViewModel) -> Bool {
        viewModel.playback != nil || viewModel.canCancelWait || viewModel.isCancellingWait
    }

    var body: some View {
        VStack(spacing: 0) {
            // BOTH obligations render when both exist. Choosing one hid the
            // other — with a reply speaking and a second target still working,
            // the wait and its Stop control disappeared entirely.
            if isPlaying {
                playbackRow
            }

            if isWaiting {
                if isPlaying {
                    Divider().overlay(Color(hex: 0x303030)).padding(.top, 8)
                }
                waitingRow.padding(.top, isPlaying ? 8 : 0)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            Theme.Palette.card,
            in: RoundedRectangle(cornerRadius: Theme.Radius.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Theme.Radius.card)
                .strokeBorder(
                    (isPlaying ? Theme.Palette.speak : Theme.Palette.awaitingHandle).opacity(0.4),
                    lineWidth: 1
                )
        )
        .overlay(alignment: .bottom) { progressBar }
    }

    private var playbackRow: some View {
        HStack(spacing: 10) {
            Image(systemName: "waveform")
                .font(.system(size: 12))
                .foregroundStyle(Theme.Palette.speakText)

            VStack(alignment: .leading, spacing: 1) {
                Text(playbackTitle)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.Palette.speakText)
                    .lineLimit(1)
                Text(playbackSubtitle)
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(Theme.Palette.textTertiary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            Button {
                isPaused ? viewModel.resumePlayback() : viewModel.pausePlayback()
            } label: {
                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Theme.Palette.speakGlyph)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(Theme.Palette.speak))
            }
            .buttonStyle(.plain)
            .help(isPaused ? "Resume" : "Pause")
            .accessibilityLabel(isPaused ? "Resume playback" : "Pause playback")

            Button(action: viewModel.stopSpeaking) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Theme.Palette.textPrimary)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(Theme.Palette.control))
            }
            .buttonStyle(.plain)
            .help("Stop speaking")
            .accessibilityLabel("Stop playback")
        }
    }

    /// Compact when it accompanies playback, full-size when it is alone.
    private var waitingRow: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.mini)
                .scaleEffect(isPlaying ? 0.5 : 0.6)
                .frame(width: 12)

            VStack(alignment: .leading, spacing: 1) {
                Text(waitingTitle)
                    .font(.system(size: isPlaying ? 11 : 12, weight: .semibold))
                    .foregroundStyle(Theme.Palette.awaiting)
                    .lineLimit(1)
                if !isPlaying, !waitingSubtitle.isEmpty {
                    Text(waitingSubtitle)
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.Palette.textTertiary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            stopWaitingButton
        }
    }

    private var playbackTitle: String {
        let name = currentReplyName.map { " \u{00B7} \($0)" } ?? ""
        return (isPaused ? "Paused" : "Speaking") + name
    }

    private var playbackSubtitle: String {
        guard let progress = viewModel.playback?.progress else { return "" }
        return "\(Int(progress * 100))% spoken"
    }

    private var waitingTitle: String {
        if viewModel.isCancellingWait { return "Stopping\u{2026}" }
        let waiting = viewModel.awaitingTargetLabels.sorted()
        // Beside playback the row is one line, so it names who rather than
        // repeating a generic heading the bar already implies.
        if isPlaying {
            return waiting.isEmpty ? "Waiting" : "Waiting on \(waiting.joined(separator: ", "))"
        }
        return "Waiting for replies"
    }

    private var waitingSubtitle: String {
        let waiting = viewModel.awaitingTargetLabels.sorted()
        if waiting.isEmpty { return "" }
        return waiting.count == 1
            ? "\(waiting[0]) is working"
            : "\(waiting.joined(separator: ", ")) are working"
    }

    private var stopWaitingButton: some View {
        Button(action: viewModel.cancelAwaiting) {
            HStack(spacing: 5) {
                Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
                Text(viewModel.isCancellingWait ? "Stopping\u{2026}" : "Stop waiting")
                    .font(.system(size: 11, weight: .semibold))
            }
            .foregroundStyle(Theme.Palette.textPrimary)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(
                Theme.Palette.control,
                in: RoundedRectangle(cornerRadius: Theme.Radius.button)
            )
            .overlay(
                RoundedRectangle(cornerRadius: Theme.Radius.button)
                    .strokeBorder(Theme.Palette.borderControl, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .disabled(viewModel.isCancellingWait)
        .opacity(viewModel.isCancellingWait ? 0.5 : 1)
        .help("Stop waiting and release the exchange. The prompt is kept.")
    }

    @ViewBuilder
    private var progressBar: some View {
        if let progress = viewModel.playback?.progress {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(Theme.Palette.track)
                    Rectangle()
                        .fill(isPaused ? Theme.Palette.pausedFill : Theme.Palette.speak)
                        .frame(width: geo.size.width * progress)
                }
            }
            .frame(height: 2)
            .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.card))
        }
    }

    private var currentReplyName: String? {
        guard let id = viewModel.playback?.replyID else { return nil }
        return viewModel.history.entry(id: id)?.reply.displayTarget
    }
}
