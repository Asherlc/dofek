import Foundation

protocol WhoopUploadTransport: AnyObject {
    var onCompletion: WhoopUploadCompletion? { get set }
    var onFinishEvents: (() -> Void)? { get set }
    func allTasks(_ completion: @escaping (Set<String>) -> Void)
    /// Returns false before reconciliation or while the uploader owns an earlier terminal result for this reservation.
    @discardableResult
    func start(request: URLRequest, file: URL, identity: String, attempt: Int) -> Bool
    func cancel(identity: String)
}
