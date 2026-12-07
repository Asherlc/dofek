import Foundation
import XCTest
@testable import ExpoWhoopBle

extension WhoopURLSessionTransportTests {
    func testRetryUsesANewAttemptIdentifierForTheSameBatch() async throws {
        let failed = expectation(description: "Original transfer failed")
        let completed = expectation(description: "Retry completed")
        let lock = NSLock()
        var attemptIds: [String] = []
        let (transport, request, file) = try makeTransport { upload in
            guard let attemptId = upload.request.value(forHTTPHeaderField: "X-Dofek-Upload-Attempt-Id"),
                  UUID(uuidString: attemptId) != nil else {
                XCTFail("Expected an upload attempt UUID")
                return
            }
            let isFirst = lock.withLock {
                attemptIds.append(attemptId)
                return attemptIds.count == 1
            }
            if isFirst {
                upload.client?.urlProtocol(upload, didFailWithError: URLError(.networkConnectionLost))
            } else {
                upload.succeed(Data("durable".utf8))
            }
        }
        transport.onCompletion = { identity, _, _, context, error in
            XCTAssertEqual(identity, "generation.batch")
            XCTAssertEqual(context.uploadAttempt?.id, lock.withLock { attemptIds.last })
            if context.attempt == 1 {
                XCTAssertEqual((error as? URLError)?.code, .networkConnectionLost)
                failed.fulfill()
            } else {
                XCTAssertNil(error)
                completed.fulfill()
            }
        }

        await reconcileTransport(transport)
        XCTAssertTrue(transport.start(request: request, file: file, identity: "generation.batch", attempt: 1))
        await fulfillment(of: [failed], timeout: 3)
        transport.cancel(identity: "generation.batch")
        XCTAssertTrue(transport.start(request: request, file: file, identity: "generation.batch", attempt: 2))
        await fulfillment(of: [completed], timeout: 3)
        XCTAssertEqual(lock.withLock { Set(attemptIds).count }, 2)
    }
}
