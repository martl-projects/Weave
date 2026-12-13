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
private struct Direct: Decodable {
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

/// The person's chats, the latest first: their groups and their direct chats. Tap one to chat in it.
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
    }

    private var chats: [Chat] = []
    private let whose = UILabel()
    private var loading = false
    private var again = false

    override func viewDidLoad() {
        super.viewDidLoad()
        // The screen's name is in its own head, large, with whose chats these are; the bar keeps only its button.
        navigationItem.backButtonTitle = "Chats"
        navigationItem.backButtonDisplayMode = .minimal
        let head = UILabel()
        head.text = "Chats"
        head.font = Theme.font(36, .heavy, rounded: true, like: .largeTitle)
        head.textColor = Theme.ink
        whose.font = Theme.font(15, .medium, like: .subheadline)
        whose.textColor = Theme.soft
        let heading = UIStackView(arrangedSubviews: [head, whose])
        heading.axis = .vertical
        heading.spacing = 2
        heading.isLayoutMarginsRelativeArrangement = true
        heading.layoutMargins = UIEdgeInsets(top: 0, left: 20, bottom: 14, right: 20)
        heading.frame = CGRect(x: 0, y: 0, width: view.bounds.width, height: 82)
        tableView.tableHeaderView = heading
        tableView.register(ChatCell.self, forCellReuseIdentifier: "chat")
        tableView.rowHeight = 78
        tableView.separatorStyle = .none
        tableView.backgroundColor = Theme.ground
        let leave = UIAction(title: "Leave this phone", image: UIImage(systemName: "rectangle.portrait.and.arrow.right"), attributes: .destructive) { [weak self] _ in self?.leave() }
        navigationItem.rightBarButtonItem = UIBarButtonItem(image: UIImage(systemName: "ellipsis.circle"), menu: UIMenu(children: [leave]))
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
                var chats = directs.map { Chat(space: $0.space, title: $0.peer.name ?? String($0.peer.did.suffix(8)), direct: true, people: [$0.peer.did], preview: $0.last.map { ($0.mine ? "You: " : "") + $0.text } ?? "", time: Times.date($0.last?.time)) }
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
                self.chats = chats.sorted { ($0.time ?? .distantPast, $1.title) > ($1.time ?? .distantPast, $0.title) }
                self.tableView.reloadData()
                self.tableView.backgroundView = chats.isEmpty ? Self.empty() : nil
            } catch {
                self.navigationItem.prompt = error.localizedDescription
            }
        }
    }

    /// A message in one line: who, and what (a mini app by its title, a file by its name).
    private static func preview(_ message: Message) -> String {
        let who = (message.by.name ?? "").split(separator: " ").first.map { "\($0): " } ?? ""
        if let widget = message.widget { return who + "▣ " + widget.title }
        if let file = message.file { return who + (message.text.isEmpty ? (file.type.hasPrefix("image/") ? "Photo" : file.name) : message.text) }
        return who + message.text.replacingOccurrences(of: "\n", with: " ")
    }

    private static func empty() -> UIView {
        let title = UILabel()
        title.text = "No chats yet"
        title.font = Theme.font(22, .bold, rounded: true, like: .title2)
        title.textColor = Theme.ink
        title.textAlignment = .center
        let more = UILabel()
        more.text = "Groups and friends from your other devices appear here."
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

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { chats.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "chat", for: indexPath) as! ChatCell
        cell.show(chats[indexPath.row])
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let chat = chats[indexPath.row]
        navigationController?.pushViewController(ChatViewController(space: chat.space, title: chat.title, direct: chat.direct), animated: true)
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
        name.text = chat.title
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
