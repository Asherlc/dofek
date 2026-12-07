import StoreKit
import XCTest
@testable import AppStoreBillingLib

final class AppStoreBillingDiagnosticsTests: XCTestCase {
    func testTypedBillingErrorKeepsIdentityWithoutAssociatedValues() {
        let diagnostics = AppStoreBillingDiagnostics.extract(
            AppStoreBillingError.productNotFound("com.dofek.private.product")
        )

        XCTAssertEqual(diagnostics.errorType, "AppStoreBillingError")
        XCTAssertEqual(diagnostics.errorCode, "productNotFound")
        XCTAssertNil(diagnostics.storeKitErrorCase)
        XCTAssertFalse(diagnostics.fields.values.contains { $0.contains("com.dofek.private.product") })
    }

    func testUnknownStoreKitErrorKeepsRootDomainAndCode() {
        let diagnostics = AppStoreBillingDiagnostics.extract(StoreKitError.unknown)

        XCTAssertEqual(diagnostics.errorType, "StoreKitError")
        XCTAssertEqual(diagnostics.errorCode, "unknown")
        XCTAssertEqual(diagnostics.storeKitErrorCase, "unknown")
        XCTAssertEqual(diagnostics.nsErrorDomain, "StoreKit.StoreKitError")
        XCTAssertEqual(diagnostics.nsErrorCode, 2)
    }

    func testNetworkStoreKitErrorKeepsRootAndTypedUnderlyingDomainAndCode() {
        let diagnostics = AppStoreBillingDiagnostics.extract(
            StoreKitError.networkError(URLError(.notConnectedToInternet))
        )

        XCTAssertEqual(diagnostics.storeKitErrorCase, "network")
        XCTAssertEqual(diagnostics.nsErrorDomain, "StoreKit.StoreKitError")
        XCTAssertEqual(diagnostics.nsErrorCode, 0)
        XCTAssertEqual(diagnostics.chain.first?.type, "StoreKitError.network")
        XCTAssertEqual(diagnostics.chain.first?.domain, "NSURLErrorDomain")
        XCTAssertEqual(diagnostics.chain.first?.code, -1009)
        XCTAssertFalse(
            diagnostics.fields.values.contains { $0.contains("The Internet connection appears to be offline") }
        )
    }

    func testNamedStoreKitCasesArePreserved() {
        let notEntitled = AppStoreBillingDiagnostics.extract(StoreKitError.notEntitled)
        XCTAssertEqual(notEntitled.errorCode, "notEntitled")
        XCTAssertEqual(notEntitled.storeKitErrorCase, "notEntitled")
        XCTAssertEqual(notEntitled.nsErrorDomain, "StoreKit.StoreKitError")

        if #available(macOS 27.0, *) {
            let presentation = AppStoreBillingDiagnostics.extract(StoreKitError.invalidPresentationContext)
            XCTAssertEqual(presentation.errorCode, "invalidPresentationContext")
            XCTAssertEqual(presentation.storeKitErrorCase, "invalidPresentationContext")
        }
    }

    func testAppleServiceUnderlyingChainIsBoundedWithoutUserInfo() {
        let underlying = NSError(
            domain: "AMSErrorDomain",
            code: 5003,
            userInfo: ["accountToken": "private-token"]
        )
        let error = NSError(
            domain: "ASDErrorDomain",
            code: 902,
            userInfo: [NSUnderlyingErrorKey: underlying]
        )

        let diagnostics = AppStoreBillingDiagnostics.extract(error)

        XCTAssertEqual(diagnostics.nsErrorDomain, "ASDErrorDomain")
        XCTAssertEqual(diagnostics.nsErrorCode, 902)
        XCTAssertEqual(diagnostics.chain.first?.domain, "ASDErrorDomain")
        XCTAssertEqual(diagnostics.chain.last?.domain, "AMSErrorDomain")
        XCTAssertEqual(diagnostics.chain.last?.code, 5003)
        XCTAssertFalse(diagnostics.fields.values.contains { $0.contains("private-token") })
    }

    func testDeepNSUnderlyingChainIsBoundedToFourEntriesWithoutUserInfo() {
        let third = NSError(
            domain: "AMSErrorDomain",
            code: 3,
            userInfo: ["token": "deep-secret"]
        )
        let second = NSError(
            domain: "ASDErrorDomain",
            code: 2,
            userInfo: [NSUnderlyingErrorKey: third]
        )
        let first = NSError(
            domain: NSURLErrorDomain,
            code: 1,
            userInfo: [NSUnderlyingErrorKey: second]
        )
        let root = NSError(
            domain: NSCocoaErrorDomain,
            code: 0,
            userInfo: [NSUnderlyingErrorKey: first, "accountToken": "root-secret"]
        )

        let diagnostics = AppStoreBillingDiagnostics.extract(root)

        XCTAssertEqual(diagnostics.chain.count, 4)
        XCTAssertEqual(
            diagnostics.chain.map(\.domain),
            ["NSCocoaErrorDomain", "NSURLErrorDomain", "ASDErrorDomain", "AMSErrorDomain"]
        )
        XCTAssertFalse(diagnostics.fields.values.contains { $0.contains("secret") })
    }

    func testProductPurchaseErrorKeepsConcreteTypeAndBridgedCode() {
        let error: Error = Product.PurchaseError.productUnavailable

        let diagnostics = AppStoreBillingDiagnostics.extract(error)

        XCTAssertEqual(diagnostics.errorType, "Product.PurchaseError")
        XCTAssertEqual(diagnostics.nsErrorDomain, "StoreKit.Product.PurchaseError")
        XCTAssertEqual(diagnostics.nsErrorCode, 1)
        XCTAssertEqual(diagnostics.chain.first?.type, "Product.PurchaseError")
    }

    func testUnverifiedWrapperKeepsVerificationDomainAndCodeWithoutPayload() {
        let wrapper = AppStoreUnverifiedTransactionError(
            verificationDomain: "StoreKit.StoreKitError",
            verificationCode: 2
        )

        XCTAssertEqual(
            wrapper.errorDescription,
            AppStoreBillingError.unverifiedTransaction.errorDescription
        )
        let diagnostics = AppStoreBillingDiagnostics.extract(wrapper)
        XCTAssertEqual(diagnostics.errorType, "AppStoreUnverifiedTransactionError")
        XCTAssertEqual(diagnostics.errorCode, "unverifiedTransaction")
        XCTAssertEqual(diagnostics.chain.last?.domain, "StoreKit.StoreKitError")
        XCTAssertEqual(diagnostics.chain.last?.type, "VerificationError")
        XCTAssertEqual(diagnostics.chain.last?.code, 2)
        XCTAssertFalse(diagnostics.fields.values.contains { $0.contains("signed") })
    }

    func testPurchaseAttemptIDValidationPreservesOriginalCasing() {
        let mixedCase = "AAAAAAAA-1111-4111-8111-111111111111"
        XCTAssertEqual(
            AppStoreBillingDiagnostics.validatedPurchaseAttemptId(mixedCase),
            mixedCase
        )
        XCTAssertNil(AppStoreBillingDiagnostics.validatedPurchaseAttemptId("not-a-uuid"))
        XCTAssertNil(AppStoreBillingDiagnostics.validatedPurchaseAttemptId(nil))
    }

    func testSystemStoreKitErrorIncludesUnderlyingChain() {
        let underlying = NSError(
            domain: NSCocoaErrorDomain,
            code: 9876,
            userInfo: ["NSLocalizedDescription": "private underlying detail"]
        )

        let diagnostics = AppStoreBillingDiagnostics.extract(StoreKitError.systemError(underlying))

        XCTAssertEqual(diagnostics.storeKitErrorCase, "system")
        XCTAssertEqual(diagnostics.errorCode, "systemError")
        XCTAssertEqual(diagnostics.nsErrorDomain, "StoreKit.StoreKitError")
        XCTAssertEqual(diagnostics.nsErrorCode, 1)
        XCTAssertEqual(diagnostics.chain.first?.type, "StoreKitError.system")
        XCTAssertEqual(diagnostics.chain.last?.domain, "NSCocoaErrorDomain")
        XCTAssertEqual(diagnostics.chain.last?.code, 9876)
        XCTAssertFalse(diagnostics.fields.values.contains { $0.contains("private underlying detail") })
    }

    func testUnrecognizedNSErrorDomainIsNotForwarded() {
        let error = NSError(
            domain: "com.example.private.domain",
            code: 7,
            userInfo: ["accountToken": "private-token"]
        )

        let diagnostics = AppStoreBillingDiagnostics.extract(error)

        XCTAssertEqual(diagnostics.errorType, "NSError")
        XCTAssertEqual(diagnostics.nsErrorDomain, "unknown")
        XCTAssertEqual(diagnostics.nsErrorCode, 7)
        XCTAssertFalse(diagnostics.fields.values.contains { $0.contains("private") })
    }

    func testForegroundScenePrefersActiveThenInactiveThenBackground() {
        XCTAssertEqual(
            AppStoreBillingDiagnostics.foregroundScene(
                from: [.background, .foregroundInactive, .foregroundActive]
            ),
            .foregroundActive
        )
        XCTAssertEqual(
            AppStoreBillingDiagnostics.foregroundScene(from: [.background, .foregroundInactive]),
            .foregroundInactive
        )
        XCTAssertEqual(
            AppStoreBillingDiagnostics.foregroundScene(from: [.background]),
            .background
        )
        XCTAssertEqual(AppStoreBillingDiagnostics.foregroundScene(from: []), .unknown)
    }

    func testEnvironmentMappingIsBounded() {
        XCTAssertEqual(AppStoreBillingDiagnostics.environment(fromRawValue: "Sandbox"), .sandbox)
        XCTAssertEqual(AppStoreBillingDiagnostics.environment(fromRawValue: "Production"), .production)
        XCTAssertEqual(AppStoreBillingDiagnostics.environment(fromRawValue: "Xcode"), .xcode)
        XCTAssertEqual(AppStoreBillingDiagnostics.environment(fromRawValue: "testflight"), .unknown)
        XCTAssertEqual(AppStoreBillingDiagnostics.environment(fromRawValue: nil), .unknown)
    }

    func testEnvironmentTrackerStartsUnknownAndRecordsBestEffortObservation() async {
        let tracker = AppStoreBillingEnvironmentTracker()
        XCTAssertEqual(tracker.current(), .unavailable)

        tracker.start {
            AppStoreBillingEnvironmentObservation(value: .sandbox, source: "appTransaction")
        }

        let deadline = Date().addingTimeInterval(1)
        while tracker.current() == .unavailable && Date() < deadline {
            await Task.yield()
        }
        XCTAssertEqual(
            tracker.current(),
            AppStoreBillingEnvironmentObservation(value: .sandbox, source: "appTransaction")
        )
    }

    func testEnvironmentTrackerDoesNotWaitForObservation() {
        let tracker = AppStoreBillingEnvironmentTracker()
        let started = expectation(description: "observation started")
        tracker.start {
            started.fulfill()
            return .unavailable
        }

        XCTAssertEqual(tracker.current(), .unavailable)
        wait(for: [started], timeout: 1)
    }

    func testFailedProbeCanRunAgainAndDoesNotReplaceVerifiedResult() async {
        let tracker = AppStoreBillingEnvironmentTracker()
        let firstStarted = expectation(description: "first probe started")
        tracker.start {
            firstStarted.fulfill()
            return .unavailable
        }
        await fulfillment(of: [firstStarted], timeout: 1)
        await waitForProbeCompletion(tracker)
        XCTAssertFalse(tracker.isProbeInFlight)
        XCTAssertEqual(tracker.current(), .unavailable)

        let known = AppStoreBillingEnvironmentObservation(
            value: .sandbox,
            source: "appTransaction"
        )
        tracker.start { known }
        await waitForValue(known, on: tracker)
        XCTAssertEqual(tracker.current(), known)
        await waitForProbeCompletion(tracker)

        let laterStarted = expectation(description: "later probe started")
        tracker.start {
            laterStarted.fulfill()
            return .unavailable
        }
        await fulfillment(of: [laterStarted], timeout: 1)
        await waitForProbeCompletion(tracker)
        XCTAssertEqual(tracker.current(), known)
    }

    private func waitForProbeCompletion(_ tracker: AppStoreBillingEnvironmentTracker) async {
        let deadline = Date().addingTimeInterval(1)
        while tracker.isProbeInFlight && Date() < deadline {
            await Task.yield()
        }
    }

    private func waitForValue(
        _ value: AppStoreBillingEnvironmentObservation,
        on tracker: AppStoreBillingEnvironmentTracker
    ) async {
        let deadline = Date().addingTimeInterval(1)
        while tracker.current() != value && Date() < deadline {
            await Task.yield()
        }
    }
}
