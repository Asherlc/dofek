import XCTest
@testable import WhoopBLE

final class WhoopQueueWriteReportTests: XCTestCase {
    private let category = WhoopQueueWriteReport.category
    private let stage = WhoopQueueWriteStage.stageSamples.name
    private func unavailable(_ reason: WhoopQueueWriteUnavailable.Reason, _ stage: String? = nil) -> WhoopQueueWriteUnavailable {
        .init(reason: reason, stage: stage)
    }

    func testValidPositiveAndZeroAreAccepted() {
        var report = WhoopQueueWriteReport()
        XCTAssertTrue(report.accept(category: category, stage: stage, bytes: 12))
        XCTAssertTrue(report.accept(category: category, stage: stage, bytes: 0))
        XCTAssertTrue(report.unavailableReasons.isEmpty)
    }

    func testAppLogicalWriteBytesAcceptsFiniteNonnegativeValuesIncludingZero() {
        XCTAssertEqual(WhoopQueueWriteReport(appLogicalWriteBytes: 12).appLogicalWriteBytes, 12)
        XCTAssertEqual(WhoopQueueWriteReport(appLogicalWriteBytes: 0).appLogicalWriteBytes, 0)
    }

    func testAppLogicalWriteBytesDefaultsToAbsentAndRejectsInvalidValues() {
        XCTAssertNil(WhoopQueueWriteReport().appLogicalWriteBytes)
        XCTAssertNil(WhoopQueueWriteReport(appLogicalWriteBytes: -1).appLogicalWriteBytes)
        XCTAssertNil(WhoopQueueWriteReport(appLogicalWriteBytes: .infinity).appLogicalWriteBytes)
        XCTAssertNil(WhoopQueueWriteReport(appLogicalWriteBytes: -.infinity).appLogicalWriteBytes)
        XCTAssertNil(WhoopQueueWriteReport(appLogicalWriteBytes: .nan).appLogicalWriteBytes)
    }

    func testAppLogicalWriteBytesAreAbsentForMixedVersions() {
        XCTAssertNil(WhoopQueueWriteReport(mixedVersions: true, appLogicalWriteBytes: 12).appLogicalWriteBytes)
    }

    func testUnknownStageIsNotAcceptedAndIsClassified() {
        var report = WhoopQueueWriteReport()
        XCTAssertFalse(report.accept(category: category, stage: "unknown", bytes: 2))
        XCTAssertEqual(report.unavailableReasons, [unavailable(.noMatchingStage)])
    }

    func testEmptyInputIsClassified() {
        let report = WhoopQueueWriteReport()
        XCTAssertEqual(report.unavailableReasons, [unavailable(.noMatchingStage)])
    }

    func testWrongCategoryWithKnownStageIsNotMatched() {
        var report = WhoopQueueWriteReport()
        XCTAssertFalse(report.accept(category: "Other", stage: stage, bytes: 7))
        XCTAssertEqual(report.unavailableReasons, [unavailable(.noMatchingStage)])
    }

    func testMissingAndNonfiniteWritesAreClassifiedByStageAndReason() {
        var report = WhoopQueueWriteReport()
        XCTAssertFalse(report.accept(category: category, stage: stage, bytes: nil))
        XCTAssertFalse(report.accept(category: category, stage: "drain_inbox", bytes: .infinity))
        XCTAssertFalse(report.accept(category: category, stage: "reserve_batch", bytes: -.infinity))
        XCTAssertFalse(report.accept(category: category, stage: "write_upload_body", bytes: .nan))
        XCTAssertFalse(report.accept(category: category, stage: "acknowledge_batch", bytes: -1))
        XCTAssertFalse(report.accept(category: "Other", stage: stage, bytes: 4))
        XCTAssertEqual(report.unavailableReasons, [
            unavailable(.missingWrites, stage), unavailable(.invalidWrites, "drain_inbox"),
            unavailable(.invalidWrites, "reserve_batch"), unavailable(.invalidWrites, "write_upload_body"),
            unavailable(.invalidWrites, "acknowledge_batch")
        ])
    }

    func testMixedVersionIsNotAcceptedEvenWithMatchingMeasurement() {
        var report = WhoopQueueWriteReport(mixedVersions: true)
        XCTAssertFalse(report.accept(category: category, stage: stage, bytes: 1))
        XCTAssertEqual(report.unavailableReasons, [unavailable(.mixedVersions)])
    }

    func testDuplicateReasonsDeduplicateAndPartialValidIsAccepted() {
        var report = WhoopQueueWriteReport()
        XCTAssertFalse(report.accept(category: category, stage: stage, bytes: nil))
        XCTAssertFalse(report.accept(category: category, stage: stage, bytes: nil))
        XCTAssertTrue(report.accept(category: category, stage: "drain_inbox", bytes: 0))
        XCTAssertEqual(report.unavailableReasons, [unavailable(.missingWrites, stage)])
    }
}
