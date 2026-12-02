import XCTest

final class OnboardingTests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    func testUnpairedUserCanOpenLocalDirectoryAndConfigureAnEntry() throws {
        let app = XCUIApplication()
        app.launch()
        app.buttons["home.apps"].tap()
        app.buttons["apps.directory"].tap()
        XCTAssertTrue(app.navigationBars["手机应用目录"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["地图"].exists)
        let label = "Sample" + UUID().uuidString.prefix(4)
        app.textFields["directory.name"].tap()
        app.textFields["directory.name"].typeText(label)
        app.textFields["directory.shortcut"].tap()
        app.textFields["directory.shortcut"].typeText("Open Sample")
        app.buttons["directory.add"].tap()
        app.terminate()
        app.launch()
        app.buttons["home.apps"].tap()
        app.buttons["apps.directory"].tap()
        let entry = app.buttons[label]
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        entry.tap()
        app.buttons["移除入口"].tap()
        XCTAssertFalse(entry.exists)
    }

    func testPairWithLocalRelay() throws {
        let env = ProcessInfo.processInfo.environment
        guard let origin = env["JARVIS_TEST_RELAY"], let code = env["JARVIS_TEST_PAIR_CODE"] else {
            throw XCTSkip("Run ios/tests/pair-simulator.cjs to start a disposable relay.")
        }
        let app = XCUIApplication()
        app.launch()
        app.buttons["home.connection"].tap()
        let address = app.textFields["中转服务地址"]
        address.tap()
        address.typeText(origin)
        let pairCode = app.secureTextFields["八位配对码"]
        pairCode.tap()
        pairCode.typeText(code)
        let pair = app.buttons["配对 iPhone"]
        pair.tap()
        let dismissed = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: pair)
        wait(for: [dismissed], timeout: 20)
        XCTAssertTrue(app.buttons["home.connection"].exists)
        app.terminate()
        app.launch()
        app.buttons["home.connection"].tap()
        XCTAssertTrue(app.buttons["检查连接"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts[origin].exists)
    }

    func testPairingStartsWithEmptyCredentials() throws {
        let app = XCUIApplication()
        app.launch()
        app.buttons["home.connection"].tap()
        let origin = app.textFields["中转服务地址"]
        XCTAssertTrue(origin.waitForExistence(timeout: 6))
        XCTAssertEqual(origin.value as? String, origin.placeholderValue)
        XCTAssertFalse(app.buttons["配对 iPhone"].isEnabled)
    }
}
