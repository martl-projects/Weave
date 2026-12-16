import XCTest

/// A push while the app is away, as far as a simulator goes: the app takes an account with a computer's link and the
/// token the check says, its node gives its address to who is in the group, and what someone writes there comes as
/// Apple would hand it over (`simctl push`). The notification must say the sender's words, which the extension's code
/// opened (on the Mac: a simulator doesn't run it for such a push). test/push.test.ts starts this and plays the rest; the two wait for each other with files.
final class PushUITests: XCTestCase {
    private let said = ProcessInfo.processInfo.environment

    override func setUp() {
        continueAfterFailure = false
    }

    func testANotificationSaysWhatWasWritten() throws {
        let link = try XCTUnwrap(said["WEAVE_LINK"], "started without a link: run test/push.test.ts")
        let app = XCUIApplication()
        for name in ["WEAVE_PUSH_TOKEN", "WEAVE_STORAGE", "WEAVE_BOOTSTRAP"] { if let value = said[name], !value.isEmpty { app.launchEnvironment[name] = value } }
        app.launch()
        XCTAssertTrue(app.buttons["Scan the code"].waitForExistence(timeout: 60), "the start screen didn't come")
        app.buttons["Paste a link or recovery words"].tap()
        let box = app.textViews.firstMatch
        box.tap()
        box.typeText(link)
        app.buttons["Bring my account here"].tap()

        // iOS asks once whether the app may notify: its question is the home screen's, not the app's.
        let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        // In the simulator's own language.
        let allow = home.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["Allow", "Erlauben"])).firstMatch
        if allow.waitForExistence(timeout: 120) { allow.tap() }
        XCTAssertTrue(app.staticTexts["Familie"].waitForExistence(timeout: 60), "the group didn't come")
        XCTAssertTrue(wait(for: "given", 240), "the phone's address didn't reach the others")

        // The app goes away, and someone writes.
        XCUIDevice.shared.press(.home)
        sleep(3)
        say("away")
        let notice = home.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Wer kommt zum Essen?")).firstMatch
        let came = notice.waitForExistence(timeout: 90)
        shot("push-1-notification")
        XCTAssertTrue(came, "the notification doesn't say what was written")
        XCTAssertTrue(notice.label.contains("Kati"), "the notification doesn't say who wrote: \(notice.label)")

        // Tapped, it leads to its chat.
        notice.tap()
        XCTAssertTrue(app.textViews["message"].waitForExistence(timeout: 60), "the tap didn't lead to the chat")
        sleep(2)
        shot("push-2-chat")
    }

    private var folder: URL { URL(fileURLWithPath: said["WEAVE_SHOTS"] ?? NSTemporaryDirectory()) }

    private func say(_ name: String) { try? Data().write(to: folder.appendingPathComponent(name)) }

    private func wait(for name: String, _ seconds: TimeInterval) -> Bool {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if FileManager.default.fileExists(atPath: folder.appendingPathComponent(name).path) { return true }
            sleep(1)
        }
        return false
    }

    private func shot(_ name: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: folder.appendingPathComponent(name + ".png"))
    }
}
