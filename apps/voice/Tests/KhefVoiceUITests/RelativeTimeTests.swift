import XCTest
@testable import KhefVoiceUI

/// The compact "40s ago" form the reply rows use.
///
/// Not `RelativeDateTimeFormatter`: it produces "1 minute ago" where the row
/// has room for "1m ago", and the rows are dense by design.
final class RelativeTimeTests: XCTestCase {

    private let now = Date(timeIntervalSince1970: 1_000_000)

    private func ago(_ seconds: TimeInterval) -> String {
        RelativeTime.short(since: now.addingTimeInterval(-seconds), now: now)
    }

    func testSecondsWithinTheFirstMinute() {
        XCTAssertEqual(ago(0), "0s ago")
        XCTAssertEqual(ago(40), "40s ago")
        XCTAssertEqual(ago(59), "59s ago")
    }

    func testMinutesFromOneMinute() {
        XCTAssertEqual(ago(60), "1m ago", "the boundary rolls over to minutes")
        XCTAssertEqual(ago(185), "3m ago", "truncates rather than rounding")
        XCTAssertEqual(ago(3_599), "59m ago")
    }

    func testHoursFromOneHour() {
        XCTAssertEqual(ago(3_600), "1h ago")
        XCTAssertEqual(ago(86_399), "23h ago")
    }

    func testDaysFromOneDay() {
        XCTAssertEqual(ago(86_400), "1d ago")
        XCTAssertEqual(ago(86_400 * 9), "9d ago")
    }

    /// Clock skew between the server timestamp and this machine can put a reply
    /// microseconds in the future. "-3s ago" would look like a bug.
    func testAFutureTimestampReadsAsNow() {
        XCTAssertEqual(ago(-5), "now")
    }
}
