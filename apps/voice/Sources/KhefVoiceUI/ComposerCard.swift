import KhefVoiceCore
import SwiftUI

/// The record button, what the panel is doing, and the actions for that state,
/// merged into one card.
///
/// Previously these were three separate regions — button, status banner, char
/// count — plus six action buttons in two rows. Collapsing them is most of what
/// makes room for the reply history at the panel's minimum size.
struct ComposerCard: View {
    @ObservedObject var viewModel: VoicePanelViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header

            // ALWAYS present, always editable. Previously the transcript
            // appeared only in recording and review, so sending destroyed what
            // you had dictated and every state change resized the card and
            // shifted the replies below it.
            transcriptEditor

            // Fixed row. Buttons enable and disable rather than appearing, so
            // nothing below ever moves.
            actionRow
        }
        .padding(12)
        .background(Theme.Palette.card, in: RoundedRectangle(cornerRadius: Theme.Radius.card))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.Radius.card)
                .strokeBorder(cardBorder, lineWidth: 1)
        )
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 12) {
            recordButton

            VStack(alignment: .leading, spacing: 2) {
                title
                Text(subtitle)
                    .font(.system(size: 12).monospacedDigit())
                    .foregroundStyle(Theme.Palette.textSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            // Constant width: the transport appeared only while playing, so
            // the title and subtitle slid sideways whenever a reply started or
            // finished speaking.
            trailingAccessory
                .frame(width: 66, alignment: .trailing)
        }
        .frame(height: 44)
    }

    private var recordButton: some View {
        Button {
            viewModel.state == .recording ? viewModel.stopRecording() : viewModel.startRecording()
        } label: {
            ZStack {
                Circle()
                    .fill(viewModel.state == .recording ? Theme.Palette.record : Color.clear)
                    .overlay(
                        Circle().strokeBorder(
                            viewModel.state == .recording ? .clear : Color(hex: 0x3D3D3D),
                            lineWidth: 1.5
                        )
                    )
                Image(systemName: viewModel.state == .recording ? "stop.fill" : "mic")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(
                        viewModel.state == .recording ? .white : Color(hex: 0xBDBDBD)
                    )
            }
            .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .disabled(viewModel.state != .recording && !viewModel.canStartRecording)
        .opacity(viewModel.state == .recording || viewModel.canStartRecording ? 1 : 0.35)
        .help(viewModel.state == .recording ? "Stop recording" : "Start recording")
        .accessibilityLabel(viewModel.state == .recording ? "Stop recording" : "Start recording")
    }

    @ViewBuilder
    private var title: some View {
        HStack(spacing: 6) {
            switch viewModel.state {
            case .recording:
                Circle().fill(Theme.Palette.record).frame(width: 8, height: 8)
            // Waiting and speaking are described by the playback bar. Showing
            // them here too put "Waiting for replies" directly above "Tap to
            // record", which said two contradictory things about one box.
            case .awaiting, .playing, .sent, .idle, .review:
                EmptyView()
            }

            Text(titleText)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(titleColor)
        }
    }

    private var titleText: String {
        switch viewModel.state {
        case .idle: return "Tap to record"
        case .recording: return "Recording"
        case .review: return "Ready to send"
        case .sent: return "Sent"
        // The composer describes the PROMPT. What the replies are doing —
        // waiting, speaking, paused — belongs to the playback bar.
        case .awaiting, .playing:
            return viewModel.transcript.isEmpty ? "Tap to record" : "Ready to send"
        }
    }

    private var titleColor: Color {
        switch viewModel.state {
        case .recording: return Theme.Palette.recordText
        case .sent: return Theme.Palette.successText
        case .idle, .review, .awaiting, .playing: return Theme.Palette.textPrimary
        }
    }

    /// What the PROMPT is: its length and where it is going.
    private var subtitle: String {
        // Reply state — waiting, speaking, progress — belongs to the playback
        // bar. Repeating it here put the same information in two places and
        // left the composer with nothing to say about the prompt.
        if viewModel.state == .playing || viewModel.state == .awaiting {
            let names = Set(viewModel.resolveTargets().map(\.label)).sorted()
            let count = viewModel.transcript.count
            guard !names.isEmpty else { return "\(count) chars" }
            return "\(count) chars \u{00B7} to \(names.joined(separator: ", "))"
        }
        if viewModel.state == .review {
            let count = viewModel.transcript.count
            // Resolved LABELS, never the raw selection keys: those are ids for
            // a session with no nickname, and a bare UUID in the subtitle is
            // unreadable. `resolveTargets` also drops keys whose session is
            // gone, so the subtitle cannot name a target the send would skip.
            let names = Set(viewModel.resolveTargets().map(\.label)).sorted()
            let targets = names.joined(separator: ", ")
            return targets.isEmpty ? "\(count) chars" : "\(count) chars \u{00B7} to \(targets)"
        }
        // Idle repeats the title otherwise — "Tap to record" twice.
        if viewModel.state == .idle {
            let names = Set(viewModel.resolveTargets().map(\.label)).sorted()
            return names.isEmpty ? "Choose a session to send to" : "Sends to \(names.joined(separator: ", "))"
        }
        return viewModel.statusMessage
    }

    /// Recording levels only.
    ///
    /// Playback lives in `PlaybackBar` below this card: pausing a reply has
    /// nothing to do with the prompt in the box. The slot keeps its width so
    /// the header does not shift when recording starts or stops.
    @ViewBuilder
    private var trailingAccessory: some View {
        if viewModel.state == .recording {
            levelBars
        } else if !viewModel.transcript.isEmpty {
            copyButton
        } else {
            Color.clear
        }
    }

    private var copyButton: some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(viewModel.transcript, forType: .string)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "doc.on.doc")
                    .font(.system(size: 10, weight: .medium))
                Text("Copy")
                    .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(Theme.Palette.textSecondary)
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(Theme.Palette.control, in: RoundedRectangle(cornerRadius: Theme.Radius.button))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.Radius.button)
                    .strokeBorder(Theme.Palette.borderControl, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .help("Copy the transcription")
        .accessibilityLabel("Copy the transcription")
    }

    private var levelBars: some View {
        HStack(spacing: 3) {
            ForEach(viewModel.audioLevels.suffix(5).indices, id: \.self) { index in
                Capsule()
                    .fill(Theme.Palette.recordText)
                    .frame(width: 3, height: max(4, viewModel.audioLevels.suffix(5)[index] * 20))
            }
        }
        .frame(height: 20)
        .accessibilityHidden(true)
    }

    // MARK: - Bodies

    /// The prompt, editable in every state.
    ///
    /// A real `TextEditor` rather than a display box: after sending, the text
    /// stays so it can be corrected and sent again. Height is CONSTANT so the
    /// reply list never shifts when the composer changes state.
    private var transcriptEditor: some View {
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: Theme.Radius.transcript)
                .fill(Theme.Palette.sunken)
                .overlay(
                    RoundedRectangle(cornerRadius: Theme.Radius.transcript)
                        .strokeBorder(
                            viewModel.state == .recording
                                ? Theme.Palette.record.opacity(0.4)
                                : Color(hex: 0x2C2C2C),
                            lineWidth: 1
                        )
                )

            if viewModel.transcript.isEmpty {
                Text(placeholder)
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.Palette.textTertiary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 14)
                    .allowsHitTesting(false)
            }

            TextEditor(text: $viewModel.transcript)
                // Same as the reply list: no permanent scroller track with a mouse.
                .scrollIndicators(.never)
                .font(.system(size: 13))
                .lineSpacing(6)
                .scrollContentBackground(.hidden)
                .background(.clear)
                .foregroundStyle(Theme.Palette.textPrimary)
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                // Room for the Clear label so text never runs under it.
                .padding(.trailing, 40)

            // On the box it acts on, top-right, where a field's clear control
            // belongs. In the button row it read as one more action among five
            // and was routinely missed.
            clearButton
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                .padding(6)
        }
        .frame(height: 132)
    }

    private var clearButton: some View {
        Button(action: viewModel.clearTranscript) {
            // Same labeled control as the session filter's Clear button.
            Text("Clear")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Theme.Palette.textTertiary)
                .padding(.horizontal, 6)
                .frame(height: 20)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(clearDisabled)
        // Gone entirely rather than dimmed: an empty box has nothing to clear.
        .opacity(clearDisabled ? 0 : 1)
        .allowsHitTesting(!clearDisabled)
        // Invisible must mean absent: disabled plus zero opacity still leaves
        // the control in the accessibility tree.
        .accessibilityHidden(clearDisabled)
        .help("Clear the prompt")
        .accessibilityLabel("Clear the prompt")
    }

    private var clearDisabled: Bool {
        viewModel.transcript.isEmpty || viewModel.state == .recording
    }

    private var placeholder: String {
        viewModel.state == .recording ? "Listening\u{2026}" : "Tap the microphone, or type here"
    }

    // MARK: - Actions

    /// The same controls in the same places, always.
    ///
    /// Buttons previously appeared and disappeared per state, so the row
    /// changed width and the panel below it moved. Disabling communicates the
    /// same thing without relocating anything the user is aiming at.
    private var actionRow: some View {
        HStack(spacing: 6) {

            // `reRecord`, not `startRecording`: the latter seeds
            // `recordingPrefix` with the existing text, so it APPENDS — which
            // is what the Append button beside it is for. Gated on whether the
            // recorder will actually start, so the control cannot look
            // available during a send while doing nothing.
            labeledButton("arrow.counterclockwise", "Re-record") { viewModel.reRecord() }
                .disabled(!viewModel.canStartRecording)
                .opacity(viewModel.canStartRecording ? 1 : 0.35)

            labeledButton("plus", "Append", tint: .green) { viewModel.appendRecording() }
                .disabled(!viewModel.canAppendRecording)
                .opacity(viewModel.canAppendRecording ? 1 : 0.35)

            // Dictation runs as one continuous utterance, so this is the only
            // way to break it into paragraphs while speaking. LABELED, not just
            // an icon: an unlabeled glyph in a row of labeled buttons reads as
            // decoration, which is how it stayed invisible after I restored it.
            labeledButton("arrow.turn.down.left", "Paragraph") {
                viewModel.insertParagraphBreak()
            }
            .disabled(viewModel.state != .recording)
            .opacity(viewModel.state == .recording ? 1 : 0.35)

            Spacer()

            sendButton
        }
    }

    private var sendButton: some View {
        Button(action: viewModel.send) {
            HStack(spacing: 5) {
                Image(systemName: "arrow.up").font(.system(size: 11, weight: .semibold))
                Text("Send").font(.system(size: 12, weight: .semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .frame(height: 28)
            .background(Theme.Palette.primary, in: RoundedRectangle(cornerRadius: Theme.Radius.button))
        }
        .buttonStyle(.plain)
        .disabled(!viewModel.canSend)
        .opacity(viewModel.canSend ? 1 : 0.4)
        // The REASON, not a generic label: "Send to the selected sessions" on a
        // disabled button tells the user nothing about what to do next.
        .help(viewModel.sendBlockedReason ?? "Send to the selected sessions")
    }

    private enum Tint { case plain, green, purple }

    private func labeledButton(
        _ symbol: String,
        _ label: String,
        tint: Tint = .plain,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: symbol).font(.system(size: 11))
                Text(label).font(.system(size: 12, weight: .medium))
            }
            .foregroundStyle(foreground(for: tint))
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(background(for: tint), in: RoundedRectangle(cornerRadius: Theme.Radius.button))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.Radius.button)
                    .strokeBorder(border(for: tint), lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .help(label)
    }

    private func foreground(for tint: Tint) -> Color {
        switch tint {
        case .plain: return Theme.Palette.textSecondary
        case .green: return Theme.Palette.appendText
        case .purple: return Color(hex: 0xDBA0F5)
        }
    }

    private func background(for tint: Tint) -> Color {
        switch tint {
        case .plain: return Theme.Palette.control
        case .green: return Theme.Palette.appendBg
        case .purple: return Color(hex: 0x2B1D33)
        }
    }

    private func border(for tint: Tint) -> Color {
        switch tint {
        case .plain: return Theme.Palette.borderControl
        case .green: return Theme.Palette.appendBorder
        case .purple: return Color(hex: 0x4B2A5C)
        }
    }

    private var cardBorder: Color {
        switch viewModel.state {
        case .recording: return Theme.Palette.record.opacity(0.5)
        case .sent: return Theme.Palette.active.opacity(0.4)
        // Reply activity tints the playback bar, not the composer.
        case .awaiting, .playing: return Theme.Palette.borderCard
        case .review: return Color(hex: 0x3A3A3A)
        case .idle: return Theme.Palette.borderCard
        }
    }

}
