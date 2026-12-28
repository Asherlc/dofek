import Foundation
import XCTest
@testable import ExpoWhoopBle

extension WhoopURLSessionTransportTests {
    func testRestoredCompletionUsesItsRequestScopedHandler() async throws {
        let completion = expectation(description: "Restored task completion reaches its transport")
        let enumerated = expectation(description: "Restored task enumeration completes")
        let (transport, _, _) = try makeTransport(restored: 1) { upload in
            upload.succeed(Data("restored".utf8))
        }
        transport.onCompletion = { _, status, data, _, error in
            XCTAssertEqual(status, 200)
            XCTAssertEqual(data, Data("restored".utf8))
            XCTAssertNil(error)
            completion.fulfill()
        }

        let (secondTransport, _, _) = try makeTransport { _ in
            XCTFail("The second fixture must not receive the first fixture's restored request")
        }
        defer { withExtendedLifetime(secondTransport) {} }
        transport.allTasks { _ in enumerated.fulfill() }

        await fulfillment(of: [completion, enumerated], timeout: 3)
    }

    func testActiveRestoredTaskIsCanceledBeforeFixtureTeardownCompletes() async throws {
        let started = expectation(description: "Restored request starts")
        let enumerated = expectation(description: "Restored task is enumerated")
        let lock = NSLock()
        var canceledDuringTeardown = false
        addTeardownBlock {
            XCTAssertTrue(lock.withLock { canceledDuringTeardown })
        }

        let (transport, _, _) = try makeTransport(restored: 1) { _ in
            started.fulfill()
        }
        transport.onCompletion = { _, status, data, _, error in
            XCTAssertNil(status)
            XCTAssertTrue(data.isEmpty)
            XCTAssertEqual((error as? URLError)?.code, .cancelled)
            lock.withLock { canceledDuringTeardown = true }
        }
        transport.allTasks { identities in
            XCTAssertEqual(identities, ["generation.batch"])
            enumerated.fulfill()
        }
        await fulfillment(of: [started, enumerated], timeout: 3)
    }
}
