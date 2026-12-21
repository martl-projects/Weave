import AuthenticationServices
import UIKit
import WeaveNode

/// A place of the person's, as the node lists it (`spaces`).
struct Space: Decodable {
    struct Channel: Decodable {
        let name: String
        /// When it was last written in.
        let last: String?
    }

    let id: String
    let kind: String
    let name: String
    let channels: [Channel]?
    /// The person may invite into it.
    let mayInvite: Bool?
    /// They asked to join and wait for an answer.
    let waiting: Bool?
}

/// Someone who asked to join with a link of the person's that needs their yes (`knocks`).
struct Knock: Decodable {
    struct Place: Decodable { let name: String }

    let id: String
    let space: Place
    let did: String
    let name: String?
    let note: String

    var who: String { name ?? "Someone" }
}

/// A message, as the node gives it (`messages`).
struct Message: Decodable {
    struct Actor: Decodable {
        let did: String
        let name: String?
        /// The agent that wrote for the person, by name, if one did.
        let agent: String?

        enum Keys: String, CodingKey { case did, name, agent }

        /// Taken leniently: what the node says of an actor may grow.
        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: Keys.self)
            did = (try? fields.decode(String.self, forKey: .did)) ?? ""
            name = try? fields.decode(String.self, forKey: .name)
            agent = try? fields.decode(String.self, forKey: .agent)
        }
    }

    struct Attachment: Decodable {
        let ref: String
        let name: String
        let size: Int
        let type: String
    }

    struct Widget: Decodable {
        let title: String
        let name: String
        /// How tall its view asks to be in a chat.
        let height: Int?
    }

    struct Reply: Decodable {
        let by: Actor
        let text: String
    }

    struct Reaction: Decodable {
        let emoji: String
        let count: Int
        let mine: Bool
    }

    let id: String
    let by: Actor
    let text: String
    let time: String
    let file: Attachment?
    let widget: Widget?
    let replyTo: Reply?
    let reactions: [Reaction]?
}

/// A direct chat with a friend, as the node lists it (`chats`).
struct Direct: Decodable {
    struct Peer: Decodable {
        let did: String
        let name: String?
    }

    struct Last: Decodable {
        let text: String
        let time: String
        let mine: Bool
    }

    let space: Space
    let peer: Peer
    let last: Last?
}

/// The node's times (ISO 8601, with or without parts of a second), and how the screens say them.
enum Times {
    private static let fine: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let plain = ISO8601DateFormatter()
    private static let clock: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .none
        formatter.timeStyle = .short
        return formatter
    }()
    private static let day: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .medium
        formatter.timeStyle = .none
        formatter.doesRelativeDateFormatting = true
        return formatter
    }()
    private static let short: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .none
        return formatter
    }()

    static func date(_ text: String?) -> Date? {
        guard let text else { return nil }
        return fine.date(from: text) ?? plain.date(from: text)
    }

    /// 14:05
    static func clock(_ date: Date) -> String { clock.string(from: date) }
    /// Today, Yesterday, 9 Dec 2026
    static func day(_ date: Date) -> String { day.string(from: date) }
    /// In a list: the time today, the weekday this week, the date before.
    static func brief(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return clock(date) }
        if let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: Date())).day, days < 7 {
            return calendar.shortWeekdaySymbols[calendar.component(.weekday, from: date) - 1]
        }
        return short.string(from: date)
    }
}

/// The person's chats, the latest first: their groups and their direct chats. Tap one to chat in it. Beside them their
/// projects, which are about their boards (a Kanban, a photo book, a game: each through its lens): tap one for those.
final class ChatsViewController: UITableViewController {
    /// One row: a group or a direct chat, with what was last said in it.
    struct Chat {
        let space: Space
        let title: String
        let direct: Bool
        /// Whose avatars its sign shows: the friend's, or the group's members'.
        var people: [String] = []
        var preview: String
        var time: Date?
        /// How much waits there unread, as the person's hint services count it (Unread).
        var unread = 0
        /// No notifications from here (the person's rule for this place, which all their devices share).
        var muted = false
    }

    /// The person's rules for what counts and notifies: the settings of Unread, the hint service Weave ships
    /// (`{rules: [{who?, space?, board?, count, notify}]}`), sealed to them, so every device of theirs has them.
    private static let unreadService = "weave-unread"
    private var settings: [String: Any] = [:]
    private var rules: [[String: Any]] { settings["rules"] as? [[String: Any]] ?? [] }

    /// A place's own rule: one that names the place and nothing narrower.
    private static func isFor(_ rule: [String: Any], _ space: String) -> Bool {
        rule["space"] as? String == space && rule["who"] == nil && rule["board"] == nil
    }

    private func isMuted(_ space: String) -> Bool {
        rules.last { Self.isFor($0, space) }.map { $0["notify"] as? Bool == false } ?? false
    }

    /// Mute a place, or let it notify again: its rule is put in place of any before (its count stays as it was).
    private func mute(_ chat: Chat, _ on: Bool) {
        let id = chat.space.id
        let counts = rules.last { Self.isFor($0, id) }?["count"] as? Bool ?? true
        var next = rules.filter { !Self.isFor($0, id) }
        if on || !counts { next.append(["space": id, "count": counts, "notify": !on]) }
        var changed = settings
        changed["rules"] = next
        Task { @MainActor in
            do {
                try await AppDelegate.node.call("setHints", [["service": Self.unreadService, "settings": changed]])
                self.settings = changed
                self.load()
            } catch {
                let say = UIAlertController(title: nil, message: error.localizedDescription, preferredStyle: .alert)
                say.addAction(UIAlertAction(title: "OK", style: .default))
                self.present(say, animated: true)
            }
        }
    }

    /// A chat's line held down: mute it, or let it notify again.
    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath, point: CGPoint) -> UIContextMenuConfiguration? {
        let chat = rows[indexPath.row]
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            let action = chat.muted
                ? UIAction(title: "Notify again", image: UIImage(systemName: "bell")) { _ in self?.mute(chat, false) }
                : UIAction(title: "Mute", image: UIImage(systemName: "bell.slash")) { _ in self?.mute(chat, true) }
            guard !chat.direct, chat.space.mayInvite == true else { return UIMenu(children: [action]) }
            let link = UIAction(title: "Make a link", image: UIImage(systemName: "link")) { _ in
                self.map { LinkMaker.open(LinkAim(space: chat.space.id, title: chat.title), from: $0) }
            }
            return UIMenu(children: [link, action])
        }
    }

    private var chats: [Chat] = []
    private var projects: [Chat] = []
    private let head = UILabel()
    private let pick = UISegmentedControl(items: ["Chats", "Projects"])
    /// What the list shows now: the chats, or the projects.
    private var rows: [Chat] { pick.selectedSegmentIndex == 1 ? projects : chats }
    private let whose = UILabel()
    /// Who waits to be let in: the first of them, to answer.
    private let knocking = UIButton(type: .system)
    private var knocks: [Knock] = []
    private var loading = false
    private var again = false

    override func viewDidLoad() {
        super.viewDidLoad()
        // The screen's name is in its own head, large, with whose chats these are; the bar keeps only its button.
        navigationItem.backButtonTitle = "Chats"
        navigationItem.backButtonDisplayMode = .minimal
        head.text = "Chats"
        head.font = Theme.font(36, .heavy, rounded: true, like: .largeTitle)
        head.textColor = Theme.ink
        whose.font = Theme.font(15, .medium, like: .subheadline)
        whose.textColor = Theme.soft
        pick.selectedSegmentIndex = 0
        pick.selectedSegmentTintColor = Theme.raised
        pick.setTitleTextAttributes([.foregroundColor: Theme.soft, .font: Theme.font(14, .semibold, rounded: true)], for: .normal)
        pick.setTitleTextAttributes([.foregroundColor: Theme.ink, .font: Theme.font(14, .semibold, rounded: true)], for: .selected)
        pick.addTarget(self, action: #selector(picked), for: .valueChanged)
        knocking.addTarget(self, action: #selector(answerKnock), for: .touchUpInside)
        knocking.isHidden = true
        let heading = UIStackView(arrangedSubviews: [head, whose, knocking, pick])
        heading.axis = .vertical
        heading.spacing = 2
        heading.setCustomSpacing(14, after: whose)
        heading.setCustomSpacing(14, after: knocking)
        heading.isLayoutMarginsRelativeArrangement = true
        heading.layoutMargins = UIEdgeInsets(top: 0, left: 20, bottom: 14, right: 20)
        heading.frame = CGRect(x: 0, y: 0, width: view.bounds.width, height: 128)
        tableView.tableHeaderView = heading
        tableView.register(ChatCell.self, forCellReuseIdentifier: "chat")
        tableView.rowHeight = 78
        tableView.separatorStyle = .none
        tableView.backgroundColor = Theme.ground
        let leave = UIAction(title: "Leave this phone", image: UIImage(systemName: "rectangle.portrait.and.arrow.right"), attributes: .destructive) { [weak self] _ in self?.leave() }
        let you = UIAction(title: "You and this phone", image: UIImage(systemName: "person.crop.circle")) { [weak self] _ in
            guard let self else { return }
            self.navigationController?.pushViewController(MeViewController(accounts: { [weak self] in self?.accounts() }, leave: { [weak self] in self?.leave() }), animated: true)
        }
        navigationItem.rightBarButtonItem = UIBarButtonItem(image: UIImage(systemName: "ellipsis.circle"), menu: UIMenu(children: [you, UIAction(title: "My accounts elsewhere", image: UIImage(systemName: "checkmark.seal")) { [weak self] _ in self?.accounts() }, leave]))
        navigationItem.rightBarButtonItem?.accessibilityIdentifier = "more"
        navigationItem.rightBarButtonItem?.tintColor = Theme.ink
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(load), for: .valueChanged)
        // Anything that happens may change what was last said somewhere: the list is read again, not more often than
        // it can be.
        AppDelegate.node.onEvent = { [weak self] event in
            NotificationCenter.default.post(name: .weaveEvent, object: nil, userInfo: event)
            self?.load()
        }
        load()
    }

    @objc private func load() {
        guard !loading else {
            again = true
            return
        }
        loading = true
        Task { @MainActor in
            defer {
                self.refreshControl?.endRefreshing()
                self.loading = false
                if self.again {
                    self.again = false
                    self.load()
                }
            }
            do {
                let node = AppDelegate.node
                if self.whose.text == nil, let name = (try? await node.state())?.name { self.whose.text = "\(name) · on this phone's own node" }
                let spaces: [Space] = try await node.call("spaces")
                let directs: [Direct] = (try? await node.call("chats")) ?? []
                self.show(knocks: (try? await node.call("knocks")) ?? [])
                var chats = directs.map { Chat(space: $0.space, title: $0.peer.name ?? String($0.peer.did.suffix(8)), direct: true, people: [$0.peer.did], preview: $0.last.map { ($0.mine ? "You: " : "") + LinkText.plain($0.text) } ?? "", time: Times.date($0.last?.time)) }
                for group in spaces where group.kind == "group" {
                    // What was last said there, for its line.
                    let last: [Message] = (try? await node.call("messages", [group.id, ["limit": 1]])) ?? []
                    let time = Times.date(last.last?.time) ?? group.channels?.compactMap { Times.date($0.last) }.max()
                    // Its members, for its photo.
                    let members = (try? await node.call("members", [group.id]) as? [[String: Any]]) ?? []
                    chats.append(Chat(space: group, title: group.name, direct: false, people: members.compactMap { $0["did"] as? String }, preview: last.last.map { Self.preview($0) } ?? "", time: time))
                }
                // What waits unread in each, asked in one go.
                if let answers = try? await node.call("hints", [["slot": "place", "subjects": chats.map { ["space": $0.space.id] }]]) as? [[String: Any]] {
                    var waiting: [String: Int] = [:]
                    for answer in answers {
                        guard let space = (answer["subject"] as? [String: Any])?["space"] as? String else { continue }
                        let counts = (answer["hints"] as? [[String: Any]] ?? []).compactMap { $0["count"] as? Int }
                        waiting[space] = counts.max() ?? 0
                    }
                    for index in chats.indices { chats[index].unread = waiting[chats[index].space.id] ?? 0 }
                }
                // The person's rules: which of these are muted.
                if let services = try? await node.call("hintServices") as? [[String: Any]], let unread = services.first(where: { $0["service"] as? String == Self.unreadService }) {
                    self.settings = unread["settings"] as? [String: Any] ?? [:]
                }
                for index in chats.indices { chats[index].muted = self.isMuted(chats[index].space.id) }
                self.chats = chats.sorted { ($0.time ?? .distantPast, $1.title) > ($1.time ?? .distantPast, $0.title) }
                // The projects, by when something was last said in one: asked nothing more of each, there may be many.
                self.projects = spaces.filter { $0.kind == "project" }
                    .map { Chat(space: $0, title: $0.name, direct: false, preview: "Boards and chat", time: $0.channels?.compactMap { Times.date($0.last) }.max(), muted: self.isMuted($0.id)) }
                    .sorted { ($0.time ?? .distantPast, $1.title) > ($1.time ?? .distantPast, $0.title) }
                self.shown()
            } catch {
                self.navigationItem.prompt = error.localizedDescription
            }
        }
    }

    private func show(knocks now: [Knock]) {
        knocks = now
        if let first = now.first {
            var look = UIButton.Configuration.tinted()
            look.baseBackgroundColor = Theme.mint
            look.baseForegroundColor = Theme.ink
            look.image = UIImage(systemName: "hand.wave.fill")
            look.imagePadding = 8
            look.title = now.count == 1 ? "\(first.who) wants to join \(first.space.name)" : "\(first.who) and \(now.count - 1) more want to join"
            look.titleLineBreakMode = .byTruncatingTail
            knocking.configuration = look
        }
        guard knocking.isHidden != now.isEmpty, let heading = tableView.tableHeaderView else { return }
        knocking.isHidden = now.isEmpty
        heading.frame.size.height = now.isEmpty ? 128 : 182
        tableView.tableHeaderView = heading
    }

    @objc private func answerKnock() {
        guard let knock = knocks.first else { return }
        let answer = { [weak self] (yes: Bool) in
            Task { @MainActor in
                do {
                    try await AppDelegate.node.call("answerKnock", [["knock": knock.id, "accept": yes]])
                    // Answered: gone at once, whatever the list is still reading.
                    if let self { self.show(knocks: self.knocks.filter { $0.id != knock.id }) }
                } catch {
                    Log.say("chat [knocks] not answered: \(error.localizedDescription)")
                    let say = UIAlertController(title: nil, message: error.localizedDescription, preferredStyle: .alert)
                    say.addAction(UIAlertAction(title: "OK", style: .default))
                    self?.present(say, animated: true)
                }
                self?.load()
            }
        }
        let ask = UIAlertController(title: "\(knock.who) wants to join \(knock.space.name)", message: knock.note.isEmpty ? "They came with a link of yours." : "“\(knock.note)”", preferredStyle: .alert)
        ask.addAction(UIAlertAction(title: "Decide later", style: .cancel))
        ask.addAction(UIAlertAction(title: "Decline", style: .destructive) { _ in _ = answer(false) })
        ask.addAction(UIAlertAction(title: "Let in", style: .default) { _ in _ = answer(true) })
        present(ask, animated: true)
    }

    @objc private func picked() {
        head.text = pick.selectedSegmentIndex == 1 ? "Projects" : "Chats"
        shown()
    }

    private func shown() {
        tableView.reloadData()
        tableView.backgroundView = rows.isEmpty ? Self.empty(projects: pick.selectedSegmentIndex == 1) : nil
    }

    /// A message in one line: who, and what (a mini app by its title, a file by its name).
    private static func preview(_ message: Message) -> String {
        let who = (message.by.name ?? "").split(separator: " ").first.map { "\($0): " } ?? ""
        if let widget = message.widget { return who + "▣ " + widget.title }
        if let file = message.file { return who + (message.text.isEmpty ? file.brief : LinkText.plain(message.text)) }
        return who + LinkText.plain(message.text).replacingOccurrences(of: "\n", with: " ")
    }

    private static func empty(projects: Bool) -> UIView {
        let title = UILabel()
        title.text = projects ? "No projects yet" : "No chats yet"
        title.font = Theme.font(22, .bold, rounded: true, like: .title2)
        title.textColor = Theme.ink
        title.textAlignment = .center
        let more = UILabel()
        more.text = projects ? "Projects from your other devices appear here, with their boards." : "Groups and friends from your other devices appear here."
        more.font = Theme.font(16, .regular, like: .callout)
        more.textColor = Theme.soft
        more.numberOfLines = 0
        more.textAlignment = .center
        let stack = UIStackView(arrangedSubviews: [title, more])
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        let box = UIView()
        box.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: box.centerYAnchor, constant: -40),
            stack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 40),
            stack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -40),
        ])
        return box
    }

    /// The person's accounts on other platforms (GitHub), each checked now by its platform's verifier: one of Weave's
    /// services, which runs on this phone and asks the platform itself. Where a verifier makes the proof itself (a
    /// sign-in with a code), an account is linked from here.
    private func accounts() {
        let say = UIAlertController(title: "My accounts elsewhere", message: "Checking…", preferredStyle: .alert)
        say.addAction(UIAlertAction(title: "OK", style: .cancel))
        present(say, animated: true)
        Task { @MainActor in
            do {
                let node = AppDelegate.node
                let found = try await node.call("accounts") as? [[String: Any]] ?? []
                let lines = found.map { account -> String in
                    let checked = account["verified"] as? Bool
                    return "\(account["platform"] as? String ?? "?"): \(account["handle"] as? String ?? "?") · \(checked == true ? "checked ✓" : checked == false ? "doesn't hold" : "couldn't be checked")"
                }
                Log.say("chat [accounts] \(lines.isEmpty ? "none" : lines.joined(separator: " | "))")
                // The platforms whose verifier proves an account in one go, and that aren't linked yet.
                let platforms = (try? await node.call("platforms") as? [[String: Any]]) ?? []
                let open = platforms.filter { platform in platform["prove"] as? Bool == true && !found.contains { $0["platform"] as? String == platform["platform"] as? String } }
                // The first dialog is replaced: an alert takes no new buttons once it is shown.
                say.dismiss(animated: false) {
                    let list = UIAlertController(title: "My accounts elsewhere", message: lines.isEmpty ? "None yet." : lines.joined(separator: "\n"), preferredStyle: .alert)
                    for platform in open {
                        guard let name = platform["platform"] as? String else { continue }
                        list.addAction(UIAlertAction(title: "Link \(platform["title"] as? String ?? name)…", style: .default) { [weak self] _ in self?.link(name) })
                    }
                    list.addAction(UIAlertAction(title: "OK", style: .cancel))
                    self.present(list, animated: true)
                }
            } catch {
                say.message = error.localizedDescription
                Log.say("chat [accounts] failed: \(error.localizedDescription)")
            }
        }
    }

    /// Link an account with its platform's own sign-in with a code: the verifier asks for a code, the person enters
    /// it there (in the browser, signed in as that account), and the verifier leaves the proof and checks it.
    private func link(_ platform: String) {
        Task { @MainActor in
            let node = AppDelegate.node
            do {
                guard let started = try await node.call("startAccountProof", [["platform": platform]]) as? [String: Any], let id = started["id"] as? String,
                      let code = started["code"] as? String, let address = (started["url"] as? String).flatMap({ URL(string: $0) }), address.scheme == "https"
                else { throw NSError(domain: "WeaveChat", code: 3, userInfo: [NSLocalizedDescriptionKey: "it gave no code"]) }
                Log.say("chat [accounts] a code came for \(platform)")
                self.present(CodeViewController(code: code, address: address), animated: true)
                let linked = try await node.call("finishAccountProof", [["id": id]]) as? [[String: Any]] ?? []
                let mine = linked.first { $0["platform"] as? String == platform }
                Log.say("chat [accounts] linked \(platform): \(mine?["handle"] as? String ?? "?") verified \(String(describing: mine?["verified"]))")
                self.tellAccounts("\(platform): \(mine?["handle"] as? String ?? "?") is linked\(mine?["verified"] as? Bool == true ? " and checked ✓" : "")")
            } catch {
                Log.say("chat [accounts] linking \(platform) failed: \(error.localizedDescription)")
                self.tellAccounts(error.localizedDescription)
            }
        }
    }

    private func tellAccounts(_ text: String) {
        let show = {
            let say = UIAlertController(title: "My accounts elsewhere", message: text, preferredStyle: .alert)
            say.addAction(UIAlertAction(title: "OK", style: .default))
            self.present(say, animated: true)
        }
        if let code = presentedViewController as? CodeViewController { code.close(then: show) } else if presentedViewController != nil { dismiss(animated: false, completion: show) } else { show() }
    }

    private func leave() {
        let ask = UIAlertController(title: "Leave this phone?", message: "Everything of your account goes from this phone. A code from your computer or your 24 words bring it back.", preferredStyle: .alert)
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        ask.addAction(UIAlertAction(title: "Leave", style: .destructive) { _ in
            Task { @MainActor in
                try? await AppDelegate.node.leave()
                (UIApplication.shared.delegate as? AppDelegate)?.show(StartViewController())
            }
        })
        present(ask, animated: true)
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "chat", for: indexPath) as! ChatCell
        cell.show(rows[indexPath.row])
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let chat = rows[indexPath.row]
        // A project opens at its boards, with its chat one tap away; anything else is a chat.
        let next: UIViewController = chat.space.kind == "project" ? BoardsViewController(space: chat.space, chat: true) : ChatViewController(space: chat.space, title: chat.title, direct: chat.direct)
        navigationController?.pushViewController(next, animated: true)
    }
}

/// The code of a sign-in elsewhere (GitHub's, to link an account): large, with a button that copies it and one that
/// opens the page it is entered at. It stays until the person closes it or the linking is done.
///
/// The page opens inside the app (iOS's own sign-in sheet, which knows who is signed in in Safari), not in Safari:
/// the node has to stay awake to hear that the code was entered, and iOS ends an app that works on in the background
/// (martl's iPhone, 14.12.2026: ended half a minute after Safari came to the front, the linking with it).
final class CodeViewController: UIViewController, ASWebAuthenticationPresentationContextProviding {
    private var page: ASWebAuthenticationSession?

    private let code: String
    private let address: URL
    private let copy = Theme.quietButton("Copy code")

    init(code: String, address: URL) {
        self.code = code
        self.address = address
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .pageSheet
        if let sheet = sheetPresentationController {
            sheet.detents = [.medium()]
            sheet.prefersGrabberVisible = true
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.ground
        let host = address.host ?? "the page"
        let title = UILabel()
        title.text = "Link your account"
        title.font = Theme.font(22, .bold, rounded: true, like: .title2)
        title.textColor = Theme.ink
        title.textAlignment = .center
        let about = UILabel()
        about.text = "Sign in to \(host) and enter this code. The page closes by itself once your account is linked."
        about.font = Theme.font(16, .regular, like: .callout)
        about.textColor = Theme.soft
        about.numberOfLines = 0
        about.textAlignment = .center
        let shown = UILabel()
        shown.text = code
        shown.font = UIFont.monospacedSystemFont(ofSize: 34, weight: .bold)
        shown.textColor = Theme.ink
        shown.textAlignment = .center
        shown.adjustsFontSizeToFitWidth = true
        shown.accessibilityIdentifier = "code"
        let open = Theme.primaryButton("Open \(host)", symbol: "safari")
        open.addTarget(self, action: #selector(openPage), for: .touchUpInside)
        copy.addTarget(self, action: #selector(copyCode), for: .touchUpInside)
        copy.configuration?.image = UIImage(systemName: "doc.on.doc", withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold))
        copy.configuration?.imagePadding = 8
        // That something is still going on here: the linking takes a few seconds after the code was entered.
        let turning = UIActivityIndicatorView(style: .medium)
        turning.color = Theme.soft
        turning.startAnimating()
        let waiting = UILabel()
        waiting.text = "Waiting for \(host)…"
        waiting.font = Theme.font(14, .medium, like: .footnote)
        waiting.textColor = Theme.soft
        let state = UIStackView(arrangedSubviews: [turning, waiting])
        state.spacing = 8
        let stateRow = UIStackView(arrangedSubviews: [state])
        stateRow.axis = .vertical
        stateRow.alignment = .center
        let stack = UIStackView(arrangedSubviews: [title, about, shown, copy, open, stateRow])
        stack.axis = .vertical
        stack.spacing = 14
        stack.setCustomSpacing(22, after: about)
        stack.setCustomSpacing(6, after: shown)
        stack.setCustomSpacing(22, after: copy)
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 34),
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28),
        ])
    }

    @objc private func copyCode() {
        UIPasteboard.general.string = code
        // Said on the button itself: the code is in the clipboard now.
        copy.configuration?.attributedTitle = AttributedString("Copied ✓", attributes: AttributeContainer([.font: Theme.font(15, .semibold, rounded: true, like: .subheadline)]))
    }

    @objc private func openPage() {
        // The code is wanted there next: copied, and said so.
        copyCode()
        // No address comes back from this page: it is closed when the linking is done (viewWillDisappear), or by hand.
        let page = ASWebAuthenticationSession(url: address, callbackURLScheme: "weave-chat-code") { _, _ in }
        page.presentationContextProvider = self
        page.prefersEphemeralWebBrowserSession = false
        self.page = page
        if !page.start() { UIApplication.shared.open(address) }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        page?.cancel()
        page = nil
    }

    /// The linking is done (or failed): the page goes, then this sheet.
    func close(then: @escaping () -> Void) {
        let page = self.page
        self.page = nil
        // From whoever showed this sheet: that takes the sheet and the page above it away in one go. Asked of the
        // sheet itself, only the page above it would go, and what comes next would find the sheet still there.
        (presentingViewController ?? self).dismiss(animated: true) {
            page?.cancel()
            then()
        }
    }
}

/// A chat's line in the list: its sign, its name, what was last said, and when.
final class ChatCell: UITableViewCell {
    private let sign = AvatarView()
    private let name = UILabel()
    private let preview = UILabel()
    private let time = UILabel()
    private let unread = UILabel()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        // Pressed, the line lights up softly, inside the screen's margins.
        let pressed = UIView()
        let glow = UIView()
        glow.backgroundColor = Theme.raised
        glow.layer.cornerRadius = 18
        glow.layer.cornerCurve = .continuous
        glow.translatesAutoresizingMaskIntoConstraints = false
        pressed.addSubview(glow)
        NSLayoutConstraint.activate([glow.topAnchor.constraint(equalTo: pressed.topAnchor, constant: 2), glow.bottomAnchor.constraint(equalTo: pressed.bottomAnchor, constant: -2), glow.leadingAnchor.constraint(equalTo: pressed.leadingAnchor, constant: 8), glow.trailingAnchor.constraint(equalTo: pressed.trailingAnchor, constant: -8)])
        selectedBackgroundView = pressed

        name.font = Theme.font(17, .semibold, rounded: true, like: .headline)
        name.textColor = Theme.ink
        preview.font = Theme.font(15, .regular, like: .subheadline)
        preview.textColor = Theme.soft
        time.font = Theme.font(13, .medium, like: .footnote)
        time.textColor = Theme.faint
        time.setContentHuggingPriority(.required, for: .horizontal)
        time.setContentCompressionResistancePriority(.required, for: .horizontal)
        let top = UIStackView(arrangedSubviews: [name, time])
        top.spacing = 8
        top.alignment = .firstBaseline
        // How much waits unread: a number in coral at the line's end.
        unread.font = Theme.font(12, .bold, rounded: true, like: .caption1)
        unread.textColor = Theme.onColour
        unread.backgroundColor = Theme.coral
        unread.textAlignment = .center
        unread.layer.cornerRadius = 10
        unread.clipsToBounds = true
        unread.setContentHuggingPriority(.required, for: .horizontal)
        unread.setContentCompressionResistancePriority(.required, for: .horizontal)
        unread.heightAnchor.constraint(equalToConstant: 20).isActive = true
        unread.widthAnchor.constraint(greaterThanOrEqualToConstant: 20).isActive = true
        let below = UIStackView(arrangedSubviews: [preview, unread])
        below.spacing = 8
        below.alignment = .center
        let texts = UIStackView(arrangedSubviews: [top, below])
        texts.axis = .vertical
        texts.spacing = 4
        for view in [sign, texts] {
            view.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(view)
        }
        NSLayoutConstraint.activate([
            sign.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 20),
            sign.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            sign.widthAnchor.constraint(equalToConstant: 54),
            sign.heightAnchor.constraint(equalToConstant: 54),
            texts.leadingAnchor.constraint(equalTo: sign.trailingAnchor, constant: 14),
            texts.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),
            texts.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(_ chat: ChatsViewController.Chat) {
        sign.square = !chat.direct
        if chat.direct, let friend = chat.people.first { sign.show(person: friend, name: chat.title) } else { sign.show(group: chat.people, name: chat.title, key: chat.space.id) }
        // A muted one says so by its name.
        if chat.muted {
            let said = NSMutableAttributedString(string: chat.title + " ")
            let bell = NSTextAttachment()
            bell.image = UIImage(systemName: "bell.slash.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold))?.withTintColor(Theme.faint, renderingMode: .alwaysOriginal)
            said.append(NSAttributedString(attachment: bell))
            name.attributedText = said
            name.accessibilityLabel = chat.title + ", muted"
        } else {
            name.attributedText = nil
            name.text = chat.title
            name.accessibilityLabel = chat.title
        }
        preview.text = chat.preview.isEmpty ? (chat.direct ? "Direct chat" : "No messages yet") : chat.preview
        time.text = chat.time.map { Times.brief($0) }
        time.textColor = chat.unread > 0 ? Theme.coral : Theme.faint
        unread.isHidden = chat.unread == 0
        unread.text = chat.unread > 99 ? " 99+ " : " \(chat.unread) "
        unread.accessibilityLabel = "\(chat.unread) unread"
    }
}

extension Notification.Name {
    /// Something happened on the node (its feed's item is the userInfo).
    static let weaveEvent = Notification.Name("weave.event")
}
