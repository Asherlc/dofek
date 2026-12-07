import Foundation
import StoreKit

/// Used only by StoreKitAdapter to retain the verification failure's domain and
/// code while keeping the same user-facing error description. It never carries
/// the signed transaction or the unverified product.
struct AppStoreUnverifiedTransactionError: LocalizedError, Sendable {
    let verificationDomain: String
    let verificationCode: Int

    var errorDescription: String? {
        AppStoreBillingError.unverifiedTransaction.errorDescription
    }
}

struct AppStoreBillingErrorChainEntry: Equatable, Sendable {
    let type: String
    let domain: String
    let code: Int?
}

struct AppStoreBillingErrorDiagnostics: Equatable, Sendable {
    let errorType: String
    let errorCode: String
    let storeKitErrorCase: String?
    let nsErrorDomain: String?
    let nsErrorCode: Int?
    let chain: [AppStoreBillingErrorChainEntry]

    /// Allowlisted, primitive-only fields safe to attach to a native error event.
    var fields: [String: String] {
        [
            "error_type": errorType,
            "error_code": errorCode,
            "storekit_error": storeKitErrorCase ?? "none",
            "ns_error_domain": nsErrorDomain ?? "none",
            "ns_error_code": nsErrorCode.map(String.init) ?? "none",
            "error_chain": chain
                .map { "\($0.domain):\($0.code.map(String.init) ?? "none")" }
                .joined(separator: ","),
        ]
    }
}

enum AppStoreBillingSceneState: String, Sendable {
    case foregroundActive
    case foregroundInactive
    case background
    case unknown
}

enum AppStoreBillingEnvironment: String, Sendable {
    case production
    case sandbox
    case xcode
    case unknown
}

struct AppStoreBillingEnvironmentObservation: Equatable, Sendable {
    let value: AppStoreBillingEnvironment
    let source: String

    static let unavailable = Self(value: .unknown, source: "unavailable")
}

/// Best-effort environment lookup. The observation starts independently and is
/// never awaited by a purchase; before it resolves the value is unknown.
final class AppStoreBillingEnvironmentTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var task: Task<Void, Never>?
    private var observation: AppStoreBillingEnvironmentObservation = .unavailable

    @discardableResult
    func start(
        load: @escaping @Sendable () async -> AppStoreBillingEnvironmentObservation
    ) -> Task<Void, Never>? {
        lock.lock()
        defer { lock.unlock() }
        guard task == nil else {
            return nil
        }
        let probe = Task.detached { [weak self] in
            let observation = await load()
            self?.complete(observation)
        }
        task = probe
        return probe
    }

    func current() -> AppStoreBillingEnvironmentObservation {
        lock.lock()
        defer { lock.unlock() }
        return observation
    }

    private func complete(_ observation: AppStoreBillingEnvironmentObservation) {
        lock.lock()
        task = nil
        // A failed later probe must not replace an already verified value.
        if observation.value != .unknown {
            self.observation = observation
        }
        lock.unlock()
    }
}

enum AppStoreBillingDiagnostics {
    private static let allowedDomains = [
        "NSCocoaErrorDomain",
        "NSURLErrorDomain",
        "StoreKitErrorDomain",
        "SKErrorDomain",
        "StoreKit.StoreKitError",
        "StoreKit.Product.PurchaseError",
        "StoreKit.VerificationResult.VerificationError",
        "StoreKit.VerificationError",
        String(reflecting: VerificationResult<Transaction>.VerificationError.self),
        "ASDErrorDomain",
        "AMSErrorDomain",
    ]

    static func extract(_ error: Error) -> AppStoreBillingErrorDiagnostics {
        if let billingError = error as? AppStoreBillingError {
            return AppStoreBillingErrorDiagnostics(
                errorType: "AppStoreBillingError",
                errorCode: billingErrorCode(billingError),
                storeKitErrorCase: nil,
                nsErrorDomain: nil,
                nsErrorCode: nil,
                chain: []
            )
        }
        if let unverified = error as? AppStoreUnverifiedTransactionError {
            let verification = NSError(
                domain: unverified.verificationDomain,
                code: unverified.verificationCode
            )
            return AppStoreBillingErrorDiagnostics(
                errorType: "AppStoreUnverifiedTransactionError",
                errorCode: "unverifiedTransaction",
                storeKitErrorCase: nil,
                nsErrorDomain: safeDomain(verification.domain),
                nsErrorCode: verification.code,
                chain: [entry(from: verification, type: "VerificationError")]
            )
        }
        if let storeKitError = error as? StoreKitError {
            return extract(storeKitError)
        }
        let nsError = error as NSError
        let concreteType = String(reflecting: Swift.type(of: error))
        let isPurchaseError = concreteType.contains("Product.PurchaseError")
        return AppStoreBillingErrorDiagnostics(
            errorType: isPurchaseError ? "Product.PurchaseError" : "NSError",
            errorCode: "ns_error",
            storeKitErrorCase: nil,
            nsErrorDomain: safeDomain(nsError.domain),
            nsErrorCode: nsError.code,
            chain: chain(from: nsError, type: isPurchaseError ? "Product.PurchaseError" : "NSError")
        )
    }

    static func foregroundScene(from states: [AppStoreBillingSceneState]) -> AppStoreBillingSceneState {
        if states.contains(.foregroundActive) {
            return .foregroundActive
        }
        if states.contains(.foregroundInactive) {
            return .foregroundInactive
        }
        if states.contains(.background) {
            return .background
        }
        return .unknown
    }

    static func environment(fromRawValue rawValue: String?) -> AppStoreBillingEnvironment {
        switch rawValue?.lowercased() {
        case "production":
            return .production
        case "sandbox":
            return .sandbox
        case "xcode":
            return .xcode
        default:
            return .unknown
        }
    }

    /// Validates without changing the supplied string, so Sentry tags keep the
    /// caller's original casing and match the mobile/server attempt ID.
    static func validatedPurchaseAttemptId(_ id: String?) -> String? {
        guard let id, UUID(uuidString: id) != nil else {
            return nil
        }
        return id
    }

    private static func extract(_ error: StoreKitError) -> AppStoreBillingErrorDiagnostics {
        let root = error as NSError
        let domain = safeDomain(root.domain)
        let code = root.code
        switch error {
        case .unknown:
            return AppStoreBillingErrorDiagnostics(
                errorType: "StoreKitError",
                errorCode: "unknown",
                storeKitErrorCase: "unknown",
                nsErrorDomain: domain,
                nsErrorCode: code,
                chain: []
            )
        case .networkError(let urlError):
            return AppStoreBillingErrorDiagnostics(
                errorType: "StoreKitError",
                errorCode: "networkError",
                storeKitErrorCase: "network",
                nsErrorDomain: domain,
                nsErrorCode: code,
                chain: chain(from: urlError as NSError, type: "StoreKitError.network")
            )
        case .systemError(let underlying):
            return AppStoreBillingErrorDiagnostics(
                errorType: "StoreKitError",
                errorCode: "systemError",
                storeKitErrorCase: "system",
                nsErrorDomain: domain,
                nsErrorCode: code,
                chain: chain(from: underlying as NSError, type: "StoreKitError.system")
            )
        case .userCancelled:
            return namedStoreKitCase("userCancelled", domain: domain, code: code)
        case .notAvailableInStorefront:
            return namedStoreKitCase("notAvailableInStorefront", domain: domain, code: code)
        case .notEntitled:
            return namedStoreKitCase("notEntitled", domain: domain, code: code)
        case .unsupported:
            return namedStoreKitCase("unsupported", domain: domain, code: code)
        #if compiler(>=6.4)
        case .invalidPresentationContext:
            return namedStoreKitCase("invalidPresentationContext", domain: domain, code: code)
        #endif
        @unknown default:
            return namedStoreKitCase("other", domain: domain, code: code)
        }
    }

    private static func namedStoreKitCase(
        _ name: String,
        domain: String,
        code: Int
    ) -> AppStoreBillingErrorDiagnostics {
        AppStoreBillingErrorDiagnostics(
            errorType: "StoreKitError",
            errorCode: name,
            storeKitErrorCase: name,
            nsErrorDomain: domain,
            nsErrorCode: code,
            chain: []
        )
    }

    private static func billingErrorCode(_ error: AppStoreBillingError) -> String {
        switch error {
        case .productNotFound:
            return "productNotFound"
        case .transactionNotFound:
            return "transactionNotFound"
        case .unsupportedProduct:
            return "unsupportedProduct"
        case .unverifiedTransaction:
            return "unverifiedTransaction"
        case .unexpectedProduct:
            return "unexpectedProduct"
        case .inactiveTransaction:
            return "inactiveTransaction"
        case .unknownPurchaseOutcome:
            return "unknownPurchaseOutcome"
        }
    }

    private static func safeDomain(_ domain: String) -> String {
        allowedDomains.contains(domain) ? domain : "unknown"
    }

    private static func chain(from error: NSError, type: String) -> [AppStoreBillingErrorChainEntry] {
        var queue: [(error: NSError, type: String)] = [(error, type)]
        var entries: [AppStoreBillingErrorChainEntry] = []
        while !queue.isEmpty, entries.count < 4 {
            let current = queue.removeFirst()
            entries.append(entry(from: current.error, type: current.type))
            for underlying in current.error.underlyingErrors {
                queue.append((underlying as NSError, "NSError"))
            }
        }
        return entries
    }

    private static func entry(from error: NSError, type: String) -> AppStoreBillingErrorChainEntry {
        AppStoreBillingErrorChainEntry(type: type, domain: safeDomain(error.domain), code: error.code)
    }
}
