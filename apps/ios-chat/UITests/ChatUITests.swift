import XCTest

/// The app in a simulator, used as a person uses it: the account comes with a computer's link, the group is there
/// with what was said in it, a message goes out and the computer's answer comes in. Then the mini app in the chat:
/// approved, its view shows what the computer voted, and a vote from here is counted. The computer, its link and the
/// network are test/simulator.test.ts's, which starts this and says them in the environment.
final class ChatUITests: XCTestCase {
    private let said = ProcessInfo.processInfo.environment

    override func setUp() {
        continueAfterFailure = false
    }

    func testAnAccountComesAndAChatGoesBothWays() throws {
        let link = try XCTUnwrap(said["WEAVE_LINK"], "started without a link: run test/simulator.test.ts")
        let app = XCUIApplication()
        // A network of the check's own, or the public one.
        // A check asks nobody for notifications: iOS's question would stand over the screens it looks at.
        app.launchEnvironment["WEAVE_CHECK"] = "1"
        if let clip = ProcessInfo.processInfo.environment["WEAVE_CLIP"] { app.launchEnvironment["WEAVE_CHECK_VIDEO"] = clip }
        if let bootstrap = said["WEAVE_BOOTSTRAP"], !bootstrap.isEmpty { app.launchEnvironment["WEAVE_BOOTSTRAP"] = bootstrap }
        // Where links are made here: the check's own page, not Weave Web's.
        if let page = said["WEAVE_LINK_PAGE"] { app.launchEnvironment["WEAVE_LINK_PAGE"] = page }
        app.launch()

        // The start: no account yet. The link is typed where a person would paste it.
        let box = app.textViews.firstMatch
        XCTAssertTrue(app.buttons["Scan the code"].waitForExistence(timeout: 60), "the start screen didn't come")
        shot("1-start")
        app.buttons["Paste a link or recovery words"].tap()
        box.tap()
        box.typeText(link)
        app.buttons["Bring my account here"].tap()

        // The groups, with the account's.
        let group = app.staticTexts["Familie"]
        XCTAssertTrue(group.waitForExistence(timeout: 120), "the group didn't come: " + app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        shot("2-chats")
        // The account's projects beside its chats: one opens at its boards, with its chat a tap away.
        app.buttons["Projects"].tap()
        let project = app.staticTexts["Spiele"]
        XCTAssertTrue(project.waitForExistence(timeout: 30), "the project didn't come: " + app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        shot("2a-projects")
        project.tap()
        XCTAssertTrue(app.buttons["Chat"].waitForExistence(timeout: 20), "the project's boards didn't open")
        shot("2b-project-boards")
        work(app)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        me(app)
        app.buttons["Chats"].tap()
        links(app)
        // Someone came with a link that asks first: said above the chats, and let in from there.
        let knock = app.buttons["Jonas wants to join Lesezeichen"]
        let knocked = knock.waitForExistence(timeout: 150)
        shot("2j-knock")
        XCTAssertTrue(knocked, "nobody knocked: " + app.buttons.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        knock.tap()
        XCTAssertTrue(app.alerts.buttons["Let in"].waitForExistence(timeout: 10), "the knock didn't ask")
        shot("2k-knock-ask")
        app.alerts.buttons["Let in"].tap()
        // Out of sight: a hidden button still counts as there.
        let answered = XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isHittable == NO"), object: knock)], timeout: 30) == .completed
        shot("2l-knock-answered")
        XCTAssertTrue(answered, "the knock still waits after its answer")
        group.tap()
        makeLink(app)

        // What the computer said before the link.
        XCTAssertTrue(line("Hallo vom Computer").waitForExistence(timeout: 30), "the group's messages didn't come")
        shot("3-chat")

        // Out, and the computer's answer in, by itself.
        let field = app.textViews["message"]
        field.tap()
        field.typeText("Hallo vom Telefon")
        app.buttons["send"].tap()
        XCTAssertTrue(line("Hallo vom Telefon").waitForExistence(timeout: 30), "what was written isn't in the chat")
        shot("4-sent")
        XCTAssertTrue(line("Antwort vom Computer").waitForExistence(timeout: 240), "the computer's answer didn't come")
        XCTAssertTrue(line("Ein Foto").waitForExistence(timeout: 60), "the computer's picture message didn't come")
        XCTAssertTrue(line("Unser eigener").waitForExistence(timeout: 60), "the computer's line with the group's sticker didn't come")
        // A large file: its row brings it in pieces when tapped, and then it opens.
        let file = app.buttons["File notizen.bin"]
        XCTAssertTrue(file.waitForExistence(timeout: 120), "the computer's file didn't come")
        sleep(4)
        shot("5-answer")
        file.tap()
        // It is brought and opens by itself (QuickLook, over the chat); closed again, its row says that it is here.
        var opened = false
        let until = Date().addingTimeInterval(240)
        while Date() < until {
            // QuickLook's own button to close, whatever this iOS calls it; its row is covered while it is open.
            if !file.exists {
                if !opened { sleep(2); shot("5a00-file") }
                opened = true
                // Its button to close is at the top right, by whatever name.
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.905, dy: 0.097)).tap()
                sleep(2)
            }
            if opened, file.exists, file.value as? String == "here" { break }
            sleep(1)
        }
        XCTAssertTrue(opened, "the file didn't open: \(file.exists ? file.value ?? "" : "its row is covered")")
        XCTAssertEqual(file.value as? String, "here", "the file's row doesn't say that it is here")
        shot("5a01-file-here")
        // The picture, tapped, fills the screen, and closes again.
        app.images.matching(NSPredicate(format: "label == %@", "Picture")).firstMatch.tap()
        XCTAssertTrue(app.buttons["Close"].waitForExistence(timeout: 20), "the picture didn't open large")
        shot("5a0-picture")
        app.buttons["Close"].tap()
        sleep(1)
        // A line held down: a reaction to it, then an answer to it.
        line("Antwort vom Computer").press(forDuration: 1.2)
        let thumb = app.buttons["👍"]
        XCTAssertTrue(thumb.waitForExistence(timeout: 20), "the held line offered no reactions: " + app.buttons.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        shot("5a-held")
        thumb.tap()
        XCTAssertTrue(line("Antwort vom Computer   👍").waitForExistence(timeout: 30), "the reaction isn't on the line")
        line("Antwort vom Computer").press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Reply"].waitForExistence(timeout: 20), "the held line offered no reply")
        app.buttons["Reply"].tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Answering Lena'")).firstMatch.waitForExistence(timeout: 20), "what is answered isn't said above the line")
        field.typeText("Danke dir")
        shot("5a2-answering")
        app.buttons["send"].tap()
        XCTAssertTrue(line("@Lena Danke dir").waitForExistence(timeout: 30), "the answer isn't in the chat")
        // A photo, as far as the simulator's photo picker lets a check drive it (as with the group's sticker below).
        let pictures = app.images.matching(NSPredicate(format: "label == 'Picture'"))
        let before = pictures.count
        app.buttons["Photo"].tap()
        sleep(4)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.17, dy: 0.43)).tap()
        sleep(8)
        if field.isHittable, pictures.count > before {
            shot("5a3-photo")
        } else if !field.isHittable {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.09, dy: 0.125)).tap()
            sleep(2)
        }
        shot("5a4-after")
        voice(app)
        video(app)
        // The person's own stickers: one chosen goes into the line as its code, and out.
        app.buttons["Stickers"].tap()
        let hello = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Hello")).firstMatch
        XCTAssertTrue(hello.waitForExistence(timeout: 60), "the stickers to choose from didn't come")
        sleep(6)
        shot("5b-stickers")
        // A sticker of the group's own from a photo, as far as the simulator's photo picker lets a check drive it:
        // each step only if the one before came, so a picker that looks different ends this part, not the check.
        let add = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Add sticker")).firstMatch
        if add.exists {
            add.tap()
            // The photos are another program's: tapped where the first one is, and closed there if no question follows.
            sleep(4)
            shot("5b2-photos")
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.17, dy: 0.43)).tap()
            let name = app.alerts.textFields.firstMatch
            if name.waitForExistence(timeout: 20) {
                name.typeText("blume")
                app.alerts.buttons["Add"].tap()
                sleep(6)
                shot("5b3-added")
            } else {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.09, dy: 0.125)).tap()
                sleep(2)
            }
        }
        XCTAssertTrue(hello.waitForExistence(timeout: 20), "the stickers to choose from are gone")
        hello.tap()
        app.buttons["send"].tap()
        sleep(4)
        shot("5c-sticker-sent")
        // The group's boards: the one the computer made, its post with what was said about it, a vote, a new post.
        app.buttons["Boards"].tap()
        let board = app.staticTexts["Pläne"]
        XCTAssertTrue(board.waitForExistence(timeout: 30), "the group's board didn't come")
        shot("5d-boards")
        board.tap()
        let plan = app.staticTexts["Sommerfest im Garten"]
        XCTAssertTrue(plan.waitForExistence(timeout: 30), "the board's post didn't come")
        sleep(4)
        shot("5e-board")
        plan.tap()
        XCTAssertTrue(line("Ich bringe Kuchen").waitForExistence(timeout: 30), "what was said about the post didn't come")
        app.buttons["vote"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Upvoted'")).firstMatch.waitForExistence(timeout: 20), "the vote wasn't taken")
        sleep(3)
        shot("5f-post")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons["New post"].tap()
        let heading = app.textFields["title"]
        XCTAssertTrue(heading.waitForExistence(timeout: 20), "the page to write a post on didn't come")
        heading.typeText("Einkaufsliste\n")
        app.textViews["text"].typeText("Brot, Tomaten, Limonade")
        shot("5g-compose")
        app.buttons["post"].tap()
        XCTAssertTrue(app.staticTexts["Einkaufsliste"].waitForExistence(timeout: 30), "the new post isn't on the board")
        shot("5h-posted")
        app.navigationBars.buttons.firstMatch.tap()
        app.navigationBars.buttons.firstMatch.tap()
        // Back up to the mini app, which the new lines pushed out of sight.
        app.tables.firstMatch.swipeDown()
        app.tables.firstMatch.swipeDown()
        app.tables.firstMatch.swipeDown()

        // The mini app the computer sent: nothing of it runs before it is approved.
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Pizza oder Pasta'")).firstMatch.tap()
        let approve = app.buttons["Approve and open"]
        XCTAssertTrue(approve.waitForExistence(timeout: 30), "the mini app didn't ask to be approved")
        shot("6-approve")
        // Its view needs its component run, which an Intel Mac's simulator can't (test/simulator.test.ts says why).
        guard said["WEAVE_VIEWS"] == "1" else {
            // Back at the list: by now its signs are drawn (the group's photo of its members).
            app.navigationBars.buttons.firstMatch.tap()
            app.navigationBars.buttons.firstMatch.tap()
            XCTAssertTrue(app.staticTexts["Familie"].waitForExistence(timeout: 20), "the list didn't come back")
            sleep(3)
            shot("7-chats-again")
            return
        }
        approve.tap()
        // Its view, with what its component folded: the computer's vote.
        let web = app.webViews.firstMatch
        XCTAssertTrue(web.staticTexts["Votes: pasta"].waitForExistence(timeout: 180), "the mini app's view didn't show its state: " + web.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        shot("7-miniapp")
        web.buttons["Pizza"].tap()
        XCTAssertTrue(web.staticTexts["Votes: pasta, pizza"].waitForExistence(timeout: 60), "the vote from the view wasn't counted")
        shot("8-voted")
        // Back in the chat it stands open where it was sent, with the same state.
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.webViews.firstMatch.staticTexts["Votes: pasta, pizza"].waitForExistence(timeout: 120), "the mini app isn't open in the chat")
        shot("9-open-in-chat")
    }

    /// The links in a chat: a post's card opens the post, a web page opens over the chat, and an invitation asks
    /// first, then its group is there with what was said in it.
    private func links(_ app: XCUIApplication) {
        app.staticTexts["Lesezeichen"].tap()
        let web = line("Lies das example.org/weave mal")
        let there = web.waitForExistence(timeout: 30)
        shot("2c-links")
        XCTAssertTrue(there, "the link isn't in its line: " + app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        let card = app.buttons["Sommerfest im Garten, Familie · Pläne"]
        XCTAssertTrue(card.waitForExistence(timeout: 30), "the post's card didn't come: " + app.buttons.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        let invitation = app.buttons["Garten, You're invited · Join"]
        XCTAssertTrue(invitation.waitForExistence(timeout: 30), "the invitation's card didn't come: " + app.buttons.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        shot("2c-links")
        card.tap()
        XCTAssertTrue(line("Ich bringe Kuchen").waitForExistence(timeout: 30), "the post's card didn't open the post")
        shot("2d-link-post")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        // Beside the link nothing opens; on it the page does.
        web.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.5)).tap()
        let done = app.buttons.matching(NSPredicate(format: "label IN {'Done', 'Fertig', 'Close', 'Schließen'}")).firstMatch
        XCTAssertFalse(done.waitForExistence(timeout: 3), "a tap beside the link opened it")
        web.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.5)).tap()
        XCTAssertTrue(done.waitForExistence(timeout: 30), "the web page didn't open: " + app.buttons.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        sleep(3)
        shot("2e-link-web")
        // The page is another program's: its button to close is tapped where it stands, at the top left.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.095, dy: 0.096)).tap()
        XCTAssertTrue(invitation.waitForExistence(timeout: 20), "the chat didn't come back")
        invitation.tap()
        XCTAssertTrue(app.alerts.buttons["Join"].waitForExistence(timeout: 20), "the invitation didn't ask")
        shot("2f-link-invitation")
        app.alerts.buttons["Join"].tap()
        XCTAssertTrue(app.navigationBars["Garten"].waitForExistence(timeout: 60), "the group didn't open after joining")
        XCTAssertTrue(line("Die Tomaten sind reif").waitForExistence(timeout: 120), "what was said in the group didn't come")
        shot("2g-link-joined")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["Garten, You're in · Open"].waitForExistence(timeout: 20), "the invitation's card doesn't say that the person is in")
        // A link of Weave Web's leads to a post in a project: asked, joined, and the post is open.
        app.buttons["Invitation, 127.0.0.1 · Open"].tap()
        let join = app.alerts.buttons["Join"]
        XCTAssertTrue(join.waitForExistence(timeout: 30), "the link didn't ask: " + app.alerts.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        shot("2h-link-page")
        join.tap()
        XCTAssertTrue(app.buttons["vote"].waitForExistence(timeout: 150), "the link didn't lead to its post")
        XCTAssertTrue(app.staticTexts["Was blüht im Winter?"].exists, "another post opened")
        sleep(2)
        shot("2i-link-page-post")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Balkon"].waitForExistence(timeout: 20), "the post's project isn't under it")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.navigationBars["Lesezeichen"].waitForExistence(timeout: 20), "the chat didn't come back")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.staticTexts["Familie"].waitForExistence(timeout: 20), "the list didn't come back")
    }

    /// Voice messages (a hum, VoiceRecorder says why): with the hands free, held down, and thrown away; each that was
    /// sent is there to play, and so is the one the computer answers with.
    private func voice(_ app: XCUIApplication) {
        let plays = app.buttons.matching(NSPredicate(format: "identifier == 'voice-play'"))
        let there = { (n: Int) in XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == %d", n), object: plays)], timeout: 90) == .completed }
        let mic = app.buttons["mic"]
        XCTAssertTrue(mic.waitForExistence(timeout: 10), "there is no button to record")
        // Thrown away: nothing goes out.
        mic.tap()
        let bin = app.buttons["Discard recording"]
        XCTAssertTrue(bin.waitForExistence(timeout: 10), "it doesn't record")
        sleep(1)
        bin.tap()
        XCTAssertTrue(mic.waitForExistence(timeout: 10), "the line didn't come back")
        // Slid to the left: thrown away too.
        mic.press(forDuration: 1.2, thenDragTo: app.buttons["Photo"])
        XCTAssertTrue(mic.waitForExistence(timeout: 10), "the line didn't come back after the slide")
        XCTAssertEqual(plays.count, 0, "what was thrown away was sent")
        // With the hands free.
        mic.tap()
        sleep(12)
        shot("5a5-voice-recording")
        app.buttons["send"].tap()
        // The computer answers the first one.
        XCTAssertTrue(there(2), "the voice message and its answer aren't there: \(plays.count)")
        // Held down, sent when let go.
        mic.press(forDuration: 2.2)
        XCTAssertTrue(there(3), "what was recorded while held wasn't sent: \(plays.count)")
        sleep(1)
        plays.element(boundBy: 1).tap()
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 10), "the computer's voice message doesn't play")
        shot("5a6-voice-playing")
        let speed = app.buttons.matching(identifier: "voice-speed").element(boundBy: 1)
        XCTAssertTrue(speed.waitForExistence(timeout: 5), "a playing voice message offers no speed: " + app.buttons.allElementsBoundByIndex.map { "\($0.identifier)/\($0.label)" }.joined(separator: " | "))
        speed.tap()
        XCTAssertEqual(speed.value as? String, "1.5×", "the speed didn't change")
        XCTAssertTrue(app.buttons["Pause"].waitForNonExistence(timeout: 40), "it doesn't come to its end")
    }

    /// In a project: an issue is taken and moved on, a new one opened, a proposal voted on, and the website the
    /// computer serves is visited, with a word said there.
    private func work(_ app: XCUIApplication) {
        let back = { app.navigationBars.buttons.element(boundBy: 0).tap() }
        let becomes = { (element: XCUIElement, format: String, value: String) in XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: format, value), object: element)], timeout: 30) == .completed }
        XCTAssertTrue(app.staticTexts["Aufgaben"].waitForExistence(timeout: 30), "the project's board of issues didn't come")
        app.staticTexts["Aufgaben"].tap()
        let issue = app.staticTexts["Würfel fehlen"]
        XCTAssertTrue(issue.waitForExistence(timeout: 30), "the issue didn't come")
        issue.tap()
        let state = app.buttons["issue-state"]
        XCTAssertTrue(state.waitForExistence(timeout: 30), "the issue doesn't say how it stands")
        XCTAssertEqual(state.value as? String, "open")
        app.buttons["issue-take"].tap()
        XCTAssertTrue(app.staticTexts["issue-whose"].waitForExistence(timeout: 30), "the issue wasn't taken")
        XCTAssertEqual(app.staticTexts["issue-whose"].label, "Taken by Lena")
        // Taken, it is in progress; from there the person says it is done.
        XCTAssertTrue(becomes(state, "value == %@", "in-progress"), "a taken issue isn't in progress: \(state.value ?? "")")
        state.tap()
        app.buttons["Done"].tap()
        XCTAssertTrue(becomes(state, "value == %@", "done"), "the issue didn't move on: \(state.value ?? "")")
        shot("2b1-issue")
        back()
        app.buttons["New issue"].tap()
        let heading = app.textFields["title"]
        XCTAssertTrue(heading.waitForExistence(timeout: 20), "the page to open an issue on didn't come")
        heading.typeText("Regeln aufschreiben\n")
        app.textViews["text"].typeText("Damit alle gleich spielen")
        app.buttons["post"].tap()
        XCTAssertTrue(app.staticTexts["Regeln aufschreiben"].waitForExistence(timeout: 30), "the new issue isn't on its board")
        shot("2b2-issues")
        back()
        app.staticTexts["Entscheidungen"].tap()
        let proposal = app.staticTexts["Spieleabend am Freitag"]
        XCTAssertTrue(proposal.waitForExistence(timeout: 30), "the proposal didn't come")
        proposal.tap()
        let yes = app.buttons["vote-yes"]
        XCTAssertTrue(yes.waitForExistence(timeout: 30), "the proposal offers no vote")
        yes.tap()
        XCTAssertTrue(becomes(yes, "value == %@", "chosen"), "the vote wasn't taken")
        XCTAssertTrue(app.staticTexts["proposal-standing"].label.hasPrefix("1 yes · 0 no"), "the vote isn't counted: \(app.staticTexts["proposal-standing"].label)")
        shot("2b3-proposal")
        back()
        back()
        // The website: the node goes to the computer, and its page shows.
        let site = app.staticTexts["Spielplatz"]
        XCTAssertTrue(site.waitForExistence(timeout: 60), "the project's website isn't listed: " + app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        site.tap()
        let page = app.webViews.staticTexts["Hallo vom Computer"]
        let shown = page.waitForExistence(timeout: 90)
        shot("2b4-website")
        XCTAssertTrue(shown, "the website's page didn't show: " + app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        app.buttons["Website chat"].tap()
        let field = app.textFields["website-message"]
        XCTAssertTrue(field.waitForExistence(timeout: 20), "the website's chat didn't open")
        field.tap()
        field.typeText("Bin da\n")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Bin da'")).firstMatch.waitForExistence(timeout: 30), "what was said on the website isn't there")
        shot("2b5-website-chat")
        app.buttons["Done"].tap()
        back()
        XCTAssertTrue(app.buttons["Chat"].waitForExistence(timeout: 20), "the project didn't come back after its website")
    }

    /// The person's own: their name changed (and back), a new look rolled and kept, and where their chats are kept.
    private func me(_ app: XCUIApplication) {
        app.buttons["more"].tap()
        app.buttons["You and this phone"].tap()
        let name = app.staticTexts["me-name"]
        let becomes = { (value: String) in XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", value), object: name)], timeout: 30) == .completed }
        XCTAssertTrue(name.waitForExistence(timeout: 20), "the person's own screen didn't come")
        XCTAssertTrue(becomes("Lena"), "it doesn't say who they are: \(name.label)")
        let rename = { (typed: String) in
            app.cells["me-rename"].tap()
            let field = app.alerts.textFields.firstMatch
            XCTAssertTrue(field.waitForExistence(timeout: 10), "the name can't be changed")
            field.typeText(typed)
            app.alerts.buttons["Save"].tap()
        }
        rename(" M")
        XCTAssertTrue(becomes("Lena M"), "the name didn't change: \(name.label)")
        app.cells["me-roll"].tap()
        let keep = app.cells["me-keep"]
        XCTAssertTrue(keep.waitForExistence(timeout: 90), "no new look was rolled")
        sleep(1)
        shot("2b6-me-rolled")
        keep.tap()
        XCTAssertTrue(keep.waitForNonExistence(timeout: 30), "the look wasn't kept")
        XCTAssertTrue(app.cells["me-held"].exists, "it doesn't say where the chats are kept")
        rename(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 2))
        XCTAssertTrue(becomes("Lena"), "the name didn't change back: \(name.label)")
        sleep(2)
        shot("2b7-me")
        app.navigationBars.buttons.element(boundBy: 0).tap()
    }

    /// A video goes out (the check's own: held on the photo button), the computer's copy of it comes in, each shows
    /// its first picture, and one plays over the chat.
    private func video(_ app: XCUIApplication) {
        guard ProcessInfo.processInfo.environment["WEAVE_CLIP"] != nil else { return }
        let videos = app.buttons.matching(identifier: "video-play")
        let there = { (n: Int) in XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "count == %d", n), object: videos)], timeout: 180) == .completed }
        app.buttons["Photo"].press(forDuration: 1.2)
        shot("5a7-video-sending")
        XCTAssertTrue(there(2), "the video and the computer's copy of it aren't there: \(videos.count)")
        XCTAssertTrue(app.staticTexts["video-sending"].waitForNonExistence(timeout: 20) || !app.staticTexts["video-sending"].isHittable, "the strip of a video that was sent stays")
        let drawn = NSPredicate(format: "value == %@", "with its picture")
        for i in 0..<2 {
            XCTAssertEqual(XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: drawn, object: videos.element(boundBy: i))], timeout: 60), .completed, "video \(i) shows no picture: \(videos.element(boundBy: i).value ?? "")")
        }
        XCTAssertTrue(videos.element(boundBy: 1).label.hasPrefix("Video 0:0"), "the computer's video doesn't say how long it is: \(videos.element(boundBy: 1).label)")
        shot("5a8-videos")
        videos.element(boundBy: 1).tap()
        let close = app.buttons["Close"]
        XCTAssertTrue(close.waitForExistence(timeout: 20), "the video doesn't open: " + app.buttons.allElementsBoundByIndex.map { "\($0.identifier)/\($0.label)" }.joined(separator: " | "))
        shot("5a9-video-playing")
        // The player puts its buttons away while it plays: closed at once, or pulled down as a person would.
        if close.exists { close.tap() } else { app.swipeDown(velocity: .fast) }
        XCTAssertTrue(app.buttons["mic"].waitForExistence(timeout: 10), "the chat didn't come back after the video")
    }

    /// A link for the group, made in the three steps the desktop has; the check's starter follows it afterwards.
    private func makeLink(_ app: XCUIApplication) {
        let share = app.navigationBars.buttons["Share"]
        XCTAssertTrue(share.waitForExistence(timeout: 20), "the group offers no link")
        share.tap()
        let message = app.textFields["link-message"]
        XCTAssertTrue(message.waitForExistence(timeout: 20), "the link's first step didn't come")
        message.tap()
        message.typeText("Komm rein\n")
        shot("3a-link-who")
        app.buttons["Next"].tap()
        XCTAssertTrue(app.switches["Needs confirmation"].waitForExistence(timeout: 10), "the second step didn't come")
        shot("3b-link-access")
        app.buttons["Next"].tap()
        XCTAssertTrue(app.switches["No link preview"].waitForExistence(timeout: 10), "the third step didn't come")
        sleep(2)
        shot("3c-link-preview")
        app.buttons["Make the link"].tap()
        let made = app.staticTexts["link-made"]
        XCTAssertTrue(made.waitForExistence(timeout: 60), "the link wasn't made: " + app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | "))
        shot("3d-link-made")
        if let folder = said["WEAVE_SHOTS"] { try? made.label.write(toFile: folder + "/made-link.txt", atomically: true, encoding: .utf8) }
        app.buttons["Done"].tap()
        XCTAssertTrue(line("Hallo vom Computer").waitForExistence(timeout: 20), "the chat didn't come back")
    }

    /// A line of the chat that says this (after its time and its sender).
    private func line(_ text: String) -> XCUIElement {
        XCUIApplication().staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// A picture of the screen, where the check's starter asked for them.
    private func shot(_ name: String) {
        guard let folder = said["WEAVE_SHOTS"] else { return }
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: folder).appendingPathComponent(name + ".png"))
    }
}
