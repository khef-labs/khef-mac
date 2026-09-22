import KhefVoiceCore
import SwiftUI

// Components shared by the panel and its session picker. Extracted from
// VoicePanelView when the picker moved into a popover — both need them, and
// neither owns them.

struct SessionChip: View {
    let title: String
    let isSelected: Bool
    let isActive: Bool
    var khefURL: URL?
    /// Non-nil when the target cannot return spoken replies (see
    /// ActiveSession.noVoiceReplyNote).
    ///
    /// This is INFORMATIONAL ONLY — the chip stays fully selectable. Dictation
    /// to a Codex session works exactly as it always has; only the spoken reply
    /// is unavailable. Blocking the send would remove a working feature to
    /// protect one that does not exist yet.
    ///
    /// Also not communicated by de-emphasis: dimming makes a live session look
    /// deleted, which is what the green/gray dot already means.
    var noVoiceReplyNote: String?
    let action: () -> Void

    private var lacksVoiceReply: Bool { noVoiceReplyNote != nil }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Circle()
                    .fill(isActive ? Color.green : Color.gray)
                    .frame(width: 5, height: 5)
                Text(title)
                    .font(.system(size: 11, weight: .medium))
                if lacksVoiceReply {
                    // Informational marker only — the chip remains selectable.
                    // Says "you will not hear a reply from this one", not
                    // "you cannot send to this one".
                    Image(systemName: "speaker.slash.fill")
                        .font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(Color.orange.opacity(0.85))
                        .accessibilityLabel(noVoiceReplyNote ?? "No voice replies")
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                isSelected ? Color.purple.opacity(0.15) : Color.white.opacity(0.06),
                in: Capsule()
            )
            .overlay(
                Capsule().strokeBorder(
                    isSelected ? Color.purple.opacity(0.4) : Color.white.opacity(0.08),
                    lineWidth: 1
                )
            )
            .foregroundStyle(isSelected ? Color.purple : .secondary)
        }
        .buttonStyle(.plain)
        .help(noVoiceReplyNote ?? "")
        .contextMenu {
            if let url = khefURL {
                Button {
                    NSWorkspace.shared.open(url)
                } label: {
                    Text("Open in Khef")
                }
            }
        }
    }
}

// MARK: - Waveform

struct FlowLayout: Layout {
    var spacing: CGFloat = 5

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let result = layout(proposal: proposal, subviews: subviews)
        return result.size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let result = layout(proposal: proposal, subviews: subviews)
        for (index, subview) in subviews.enumerated() {
            guard index < result.positions.count else { break }
            subview.place(at: CGPoint(x: bounds.minX + result.positions[index].x, y: bounds.minY + result.positions[index].y), proposal: .unspecified)
        }
    }

    private func layout(proposal: ProposedViewSize, subviews: Subviews) -> (size: CGSize, positions: [CGPoint]) {
        let maxWidth = proposal.width ?? .infinity
        var positions: [CGPoint] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x + size.width > maxWidth, x > 0 {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            positions.append(CGPoint(x: x, y: y))
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }

        return (CGSize(width: maxWidth, height: y + rowHeight), positions)
    }
}
