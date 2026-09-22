import XCTest
@testable import KhefVoiceUI

/// Verifies the synchronization primitive itself.
///
/// Appropriate as a helper test: the ViewModel cancellation test remains the
/// production-wiring proof, but a harness primitive that silently resumes the
/// wrong waiter would make every test built on it unreliable — and this exact
/// bug (drain-all on cancel) shipped in the first version.
final class SignalChannelTests: XCTestCase {

    /// Cancelling one consumer must not release the others.
    func testCancellingOneWaiterDoesNotReleaseTheOther() async throws {
        let channel = SignalChannel()

        // Both registrations are observable, so no polling and no real-time
        // negative inference is needed.
        let bothParked = expectation(description: "both consumers parked")
        bothParked.expectedFulfillmentCount = 2
        await channel.setOnWaiterRegistered { bothParked.fulfill() }

        let firstFinished = expectation(description: "cancelled waiter completes")
        let first = Task {
            await channel.next()
            firstFinished.fulfill()
        }
        let second = Task {
            await channel.next()
        }
        await fulfillment(of: [bothParked], timeout: 3)

        first.cancel()
        await fulfillment(of: [firstFinished], timeout: 3)

        // Direct proof the survivor stayed parked, rather than inferring it
        // from a timed non-event.
        let remaining = await channel.waiterCount
        XCTAssertEqual(remaining, 1, "cancelling one waiter must not release the other")

        // And a real signal still releases it.
        let secondReleased = expectation(description: "surviving waiter released by a signal")
        let watcher = Task {
            await second.value
            secondReleased.fulfill()
        }
        await channel.send()
        await fulfillment(of: [secondReleased], timeout: 3)
        _ = await watcher.value
    }

    /// A signal sent with nobody waiting is kept, not dropped.
    func testSignalSentWithNoWaiterIsBuffered() async throws {
        let channel = SignalChannel()
        await channel.send()

        let consumed = expectation(description: "buffered signal is consumed")
        Task {
            await channel.next()
            consumed.fulfill()
        }
        await fulfillment(of: [consumed], timeout: 3)
    }
}
