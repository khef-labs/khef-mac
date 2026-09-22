import SwiftUI

/// Colours and metrics from the panel design.
///
/// Named rather than inlined so a value used in four places changes once, and
/// so the meaning is legible at the call site: `Theme.Color.unheard` says why
/// a dot is purple where `#C56EF2` does not.
enum Theme {

    enum Palette {
        // Neutrals
        static let window = Color(hex: 0x191919)
        static let card = Color(hex: 0x222222)
        static let list = Color(hex: 0x1F1F1F)
        static let sunken = Color(hex: 0x141414)
        static let quote = Color(hex: 0x1A1A1A)
        static let control = Color(hex: 0x2A2A2A)
        static let borderCard = Color(hex: 0x2A2A2A)
        static let borderControl = Color(hex: 0x343434)

        static let textPrimary = Color(hex: 0xECECEC)
        static let textSecondary = Color(hex: 0x9D9D9D)
        static let textTertiary = Color(hex: 0x8A8A8A)
        static let heardBody = Color(hex: 0xA8A8A8)

        static let meterHeard = Color(hex: 0x6A6A6A)
        static let meterEmpty = Color(hex: 0x2C2C2C)

        // Selection
        static let chipBg = Color(hex: 0x341B3F)
        static let chipBorder = Color(hex: 0x7A3992)
        static let chipText = Color(hex: 0xE262F2)
        static let primary = Color(hex: 0x8E3FC0)

        /// Unheard replies. Purple because it is the selection colour already:
        /// an unheard reply is the one the panel is drawing you toward.
        static let unheard = Color(hex: 0xC56EF2)
        static let unheardText = Color(hex: 0xBF93DE)
        static let unheardPlayBg = Color(hex: 0x3A2347)
        static let unheardPlayBorder = Color(hex: 0x6D3A85)
        static let unheardPlayFg = Color(hex: 0xE7A6FF)
        static let pillBg = Color(hex: 0x2E1C38)
        static let pillBorder = Color(hex: 0x5A2F70)
        static let pillText = Color(hex: 0xE2A3FF)
        static let awaiting = Color(hex: 0xD08AF5)
        static let awaitingHandle = Color(hex: 0xB36BE6)

        static let active = Color(hex: 0x4CD264)
        static let successText = Color(hex: 0x5FD47A)
        static let appendBg = Color(hex: 0x1F2A21)
        static let appendBorder = Color(hex: 0x2E4533)
        static let appendText = Color(hex: 0x7FD892)

        static let mutedBg = Color(hex: 0x3A2A12)
        static let mutedBorder = Color(hex: 0x7A5418)
        static let mutedText = Color(hex: 0xFFB340)
        static let cantSpeak = Color(hex: 0xFF9F0A)

        /// Recording. A new colour: orange already means muted and green means
        /// active, so neither could carry "the microphone is live".
        static let record = Color(hex: 0xFF453A)
        static let recordText = Color(hex: 0xFF6A61)

        /// Speaking. Also new, for the same reason.
        static let speak = Color(hex: 0x40C8C0)
        static let speakText = Color(hex: 0x5FD6CE)
        static let speakGlyph = Color(hex: 0x0C1F1E)
        static let rowPlaying = Color(hex: 0x162726)
        static let rowPaused = Color(hex: 0x1B2424)
        static let track = Color(hex: 0x22403D)
        static let pausedFill = Color(hex: 0x3B7F7A)
        static let pausedPlayBg = Color(hex: 0x1F3B39)
        static let pausedPlayFg = Color(hex: 0x6FE0D7)

        static let rowHover = Color(hex: 0x262626)
        static let rowNew = Color(hex: 0x261D2D)
    }

    enum Radius {
        static let window: CGFloat = 16
        static let card: CGFloat = 12
        static let list: CGFloat = 10
        static let transcript: CGFloat = 8
        static let button: CGFloat = 7
        static let smallButton: CGFloat = 6
    }
}

extension Color {
    /// `Color(hex: 0x191919)` reads closer to the design spec than the
    /// three-component form, and the spec is the source of truth here.
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: 1
        )
    }
}

/// How long ago, in the compact form the reply rows use.
///
/// Not `RelativeDateTimeFormatter`: it produces "1 minute ago" where the row
/// has space for "1m ago", and the rows are dense by design.
enum RelativeTime {
    static func short(since date: Date, now: Date = Date()) -> String {
        let seconds = Int(now.timeIntervalSince(date))
        switch seconds {
        case ..<0: return "now"
        case 0..<60: return "\(seconds)s ago"
        case 60..<3600: return "\(seconds / 60)m ago"
        case 3600..<86_400: return "\(seconds / 3600)h ago"
        default: return "\(seconds / 86_400)d ago"
        }
    }
}
