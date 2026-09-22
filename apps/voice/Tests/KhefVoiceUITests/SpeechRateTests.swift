import AVFoundation
import XCTest
@testable import KhefVoiceUI

/// The speech rate is persisted rather than hardcoded so Phase 5 can put a
/// control on it. These cover the storage and clamping rules only — whether
/// audio actually comes out slower is an audio-hardware property and is
/// verified by ear, not here.
final class SpeechRateTests: XCTestCase {

    /// A per-test suite, so nothing touches the real user defaults or leaks
    /// between tests.
    private func freshDefaults(
        _ name: String = UUID().uuidString
    ) throws -> UserDefaults {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defaults.removePersistentDomain(forName: name)
        addTeardownBlock { defaults.removePersistentDomain(forName: name) }
        return defaults
    }

    func testDefaultsToTheSlowerRateWhenNothingIsStored() throws {
        let player = SpeechPlayerClient(defaults: try freshDefaults())

        XCTAssertEqual(player.rate, SpeechPlayerClient.defaultRate)
    }

    /// The whole point of the change: slower than the system default, which
    /// read technical prose faster than is comfortable to follow.
    func testTheDefaultIsSlowerThanTheSystemDefault() {
        XCTAssertLessThan(
            SpeechPlayerClient.defaultRate, AVSpeechUtteranceDefaultSpeechRate,
            "replies are paragraphs of prose, not short notifications"
        )
        XCTAssertGreaterThanOrEqual(
            SpeechPlayerClient.defaultRate, AVSpeechUtteranceMinimumSpeechRate,
            "and still within the platform's range"
        )
    }

    func testARateSetNowIsReadBackByTheNextInstance() throws {
        let defaults = try freshDefaults()

        SpeechPlayerClient(defaults: defaults).rate = 0.40

        XCTAssertEqual(SpeechPlayerClient(defaults: defaults).rate, 0.40, accuracy: 0.0001)
    }

    /// Out-of-range values are silently ignored by AVSpeechUtterance, which
    /// would present as the setting doing nothing at all.
    func testRatesOutsideThePlatformRangeAreClamped() throws {
        let player = SpeechPlayerClient(defaults: try freshDefaults())

        player.rate = 99
        XCTAssertEqual(player.rate, AVSpeechUtteranceMaximumSpeechRate)

        player.rate = -1
        XCTAssertEqual(player.rate, AVSpeechUtteranceMinimumSpeechRate)
    }

    func testAClampedRateIsWhatGetsPersisted() throws {
        let defaults = try freshDefaults()

        SpeechPlayerClient(defaults: defaults).rate = 99

        // Assert on the STORED bytes, not on a re-read: init clamps too, so a
        // round trip passes even when the raw 99 was written. The read path
        // would be covering for the write path.
        XCTAssertEqual(
            defaults.object(forKey: "voice.speechRate") as? Float,
            AVSpeechUtteranceMaximumSpeechRate,
            "the stored value must already be valid, not clamped again on read"
        )
        XCTAssertEqual(
            SpeechPlayerClient(defaults: defaults).rate,
            AVSpeechUtteranceMaximumSpeechRate
        )
    }

    /// A stored 0.0 is silence, and `float(forKey:)` cannot tell it from "never
    /// set" — so reading through it would turn a missing key into mute.
    func testAStoredZeroIsTreatedAsARateNotAsUnset() throws {
        let defaults = try freshDefaults()
        defaults.set(Float(0), forKey: "voice.speechRate")

        let rate = SpeechPlayerClient(defaults: defaults).rate

        XCTAssertNotEqual(rate, SpeechPlayerClient.defaultRate, "0 is a stored value")
        XCTAssertEqual(rate, AVSpeechUtteranceMinimumSpeechRate, "clamped up into range")
    }
}
