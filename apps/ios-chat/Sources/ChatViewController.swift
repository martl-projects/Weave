import UIKit
import WeaveNode

/// One chat, a group's or a direct one, as a stream of lines, the way a live chat reads (martl, 10.12.2026: like
/// Twitch's, not the bubbles a phone's messenger has): each line is who, in their own colour, and what, all on the
/// left, close together; the time stands between them where a while went by. What others write comes by itself. A
/// mini app is a card in the stream and opens large; a group's boards are behind the button at the top.
///
/// A post's chat is the same stream under the post itself (its picture, its text, the person's vote): what is talked
/// about stands on top, the talk runs below.
final class ChatViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UITextViewDelegate {
    /// What the table shows: when (where a day begins or a while went by), or a message's line.
    private enum Row {
        case mark(String)
        case message(Message)
    }

    /// A while: after so long without a word, the stream says the time again.
    private static let pause: TimeInterval = 15 * 60

    private let space: Space
    private let direct: Bool
    /// The post this is the chat of, and its head above the stream.
    private var post: Post?
    private var head: PostHeaderView?
    private var rows: [Row] = []
    private var count = 0
    private let table = UITableView(frame: .zero, style: .plain)
    private let field = UITextView()
    private let hint = UILabel()
    private let stickers = UIButton(type: .system)
    private var me: String?
    /// The group's own stickers: their pictures by name.
    private var group: [String: String] = [:]
    private let send = UIButton(type: .system)
    private var fieldHeight: NSLayoutConstraint?
    private var watching: NSObjectProtocol?
    private var keyboard: NSObjectProtocol?

    init(space: Space, title: String, direct: Bool, post: Post? = nil) {
        self.space = space
        self.direct = direct
        self.post = post
        super.init(nibName: nil, bundle: nil)
        self.title = title
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    deinit {
        if let watching { NotificationCenter.default.removeObserver(watching) }
        if let keyboard { NotificationCenter.default.removeObserver(keyboard) }
    }

    /// The last line, in sight.
    private func toEnd(animated: Bool) {
        guard !rows.isEmpty else { return }
        table.layoutIfNeeded()
        let last = IndexPath(row: rows.count - 1, section: 0)
        table.scrollToRow(at: last, at: .bottom, animated: animated)
        // Once more when the rows have their real heights: a tall last one (a picture) was only guessed at before.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.rows.count == last.row + 1 else { return }
            self.table.layoutIfNeeded()
            self.table.scrollToRow(at: last, at: .bottom, animated: false)
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        view.backgroundColor = Theme.ground

        table.dataSource = self
        table.delegate = self
        table.register(StreamCell.self, forCellReuseIdentifier: "message")
        table.register(MarkCell.self, forCellReuseIdentifier: "mark")
        table.separatorStyle = .none
        table.allowsSelection = false
        table.backgroundColor = .clear
        table.keyboardDismissMode = .interactive
        table.contentInset.bottom = 8
        table.translatesAutoresizingMaskIntoConstraints = false
        // A group's boards that show through a lens.
        if !direct {
            let boards = UIBarButtonItem(image: UIImage(systemName: "square.stack.3d.up"), style: .plain, target: self, action: #selector(boards))
            boards.accessibilityLabel = "Boards"
            boards.tintColor = Theme.ink
            navigationItem.rightBarButtonItem = boards
        }

        // The line to write in: a pill on a bar of frosted glass, the stream running under it.
        let bar = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
        bar.translatesAutoresizingMaskIntoConstraints = false
        let edge = UIView()
        edge.backgroundColor = Theme.hairline
        edge.translatesAutoresizingMaskIntoConstraints = false
        field.font = Theme.font(16, .regular)
        field.textColor = Theme.ink
        field.delegate = self
        field.isScrollEnabled = false
        field.backgroundColor = Theme.surface
        field.layer.cornerRadius = 21
        field.layer.cornerCurve = .continuous
        field.layer.borderWidth = 1
        field.layer.borderColor = Theme.hairline.cgColor
        field.textContainerInset = UIEdgeInsets(top: 11, left: 12, bottom: 11, right: 12)
        field.accessibilityIdentifier = "message"
        field.translatesAutoresizingMaskIntoConstraints = false
        hint.text = post == nil ? "Send a message" : "Say something about it"
        if let post {
            // The post itself, above what is said about it.
            let head = PostHeaderView()
            head.show(post)
            head.onVote = { [weak self] value in self?.vote(value) }
            self.head = head
            table.tableHeaderView = head
        }
        hint.font = field.font
        hint.textColor = Theme.faint
        hint.translatesAutoresizingMaskIntoConstraints = false
        field.addSubview(hint)
        var look = UIButton.Configuration.filled()
        look.image = UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .bold))
        look.baseBackgroundColor = Theme.coral
        look.baseForegroundColor = Theme.onColour
        look.cornerStyle = .capsule
        send.configuration = look
        send.configurationUpdateHandler = { button in
            // Nothing to send: the button steps back.
            button.configuration?.baseBackgroundColor = button.isEnabled ? Theme.coral : Theme.raised
            button.configuration?.baseForegroundColor = button.isEnabled ? Theme.onColour : Theme.faint
        }
        send.addTarget(self, action: #selector(say), for: .touchUpInside)
        send.accessibilityIdentifier = "send"
        send.accessibilityLabel = "Send"
        send.isEnabled = false
        send.translatesAutoresizingMaskIntoConstraints = false

        view.addSubview(table)
        view.addSubview(bar)
        bar.contentView.addSubview(edge)
        stickers.setImage(UIImage(systemName: "face.smiling", withConfiguration: UIImage.SymbolConfiguration(pointSize: 22, weight: .medium)), for: .normal)
        stickers.tintColor = Theme.soft
        stickers.accessibilityLabel = "Stickers"
        stickers.addTarget(self, action: #selector(chooseSticker), for: .touchUpInside)
        stickers.translatesAutoresizingMaskIntoConstraints = false
        bar.contentView.addSubview(stickers)
        bar.contentView.addSubview(field)
        bar.contentView.addSubview(send)
        let fieldHeight = field.heightAnchor.constraint(equalToConstant: 42)
        self.fieldHeight = fieldHeight
        NSLayoutConstraint.activate([
            table.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            table.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            table.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            table.bottomAnchor.constraint(equalTo: bar.topAnchor),
            bar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            bar.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            edge.topAnchor.constraint(equalTo: bar.contentView.topAnchor),
            edge.leadingAnchor.constraint(equalTo: bar.contentView.leadingAnchor),
            edge.trailingAnchor.constraint(equalTo: bar.contentView.trailingAnchor),
            edge.heightAnchor.constraint(equalToConstant: 1 / UIScreen.main.scale),
            field.topAnchor.constraint(equalTo: bar.contentView.topAnchor, constant: 8),
            field.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -8),
            stickers.leadingAnchor.constraint(equalTo: bar.contentView.leadingAnchor, constant: 10),
            stickers.bottomAnchor.constraint(equalTo: field.bottomAnchor, constant: -3),
            stickers.widthAnchor.constraint(equalToConstant: 36),
            stickers.heightAnchor.constraint(equalToConstant: 36),
            field.leadingAnchor.constraint(equalTo: stickers.trailingAnchor, constant: 6),
            field.trailingAnchor.constraint(equalTo: send.leadingAnchor, constant: -8),
            fieldHeight,
            send.trailingAnchor.constraint(equalTo: bar.contentView.trailingAnchor, constant: -14),
            send.bottomAnchor.constraint(equalTo: field.bottomAnchor, constant: -3),
            send.widthAnchor.constraint(equalToConstant: 36),
            send.heightAnchor.constraint(equalToConstant: 36),
            hint.leadingAnchor.constraint(equalTo: field.leadingAnchor, constant: 17),
            hint.topAnchor.constraint(equalTo: field.topAnchor, constant: 11),
        ])

        // Something of this chat came (a message, a reaction): read again.
        watching = NotificationCenter.default.addObserver(forName: .weaveEvent, object: nil, queue: .main) { [weak self] note in
            guard let self, let scope = note.userInfo?["scope"] as? String, scope.hasSuffix(self.space.id) else { return }
            self.load()
        }
        // The keyboard comes: the stream's end stays in sight above it.
        keyboard = NotificationCenter.default.addObserver(forName: UIResponder.keyboardDidShowNotification, object: nil, queue: .main) { [weak self] _ in self?.toEnd(animated: true) }
        load()
    }

    private func load() {
        Task { @MainActor in
            do {
                let wasAtEnd = self.rows.isEmpty || (self.table.indexPathsForVisibleRows?.last?.row ?? 0) >= self.rows.count - 2
                // A post's chat is asked for by the post.
                var asking: [Any] = [self.space.id]
                if let post = self.post { asking.append(["post": post.id]) }
                let messages: [Message] = try await AppDelegate.node.call("messages", asking)
                // The post may have changed too (a vote, an edit).
                if let id = self.post?.id, let now: Post = try? await AppDelegate.node.call("post", [id]) {
                    self.post = now
                    self.head?.show(now)
                    self.fitHead()
                }
                let own = await Stickers.ofGroup(self.space.id)
                self.group = Dictionary(own.map { ($0.name, $0.image) }, uniquingKeysWith: { first, _ in first })
                let grew = messages.count != self.count
                self.count = messages.count
                self.rows = Self.laidOut(messages)
                self.table.reloadData()
                self.table.backgroundView = messages.isEmpty && self.post == nil ? Self.quiet() : nil
                if wasAtEnd, grew { self.toEnd(animated: false) }
            } catch {
                self.navigationItem.prompt = error.localizedDescription
            }
        }
    }

    /// The messages, with the time where a day begins or a while went by.
    private static func laidOut(_ messages: [Message]) -> [Row] {
        var rows: [Row] = []
        var day: String?
        var before: Date?
        for message in messages {
            if let time = Times.date(message.time) {
                let today = Times.day(time)
                if today != day || time.timeIntervalSince(before ?? .distantPast) > pause { rows.append(.mark("\(today) · \(Times.clock(time))")) }
                day = today
                before = time
            }
            rows.append(.message(message))
        }
        return rows
    }

    private static func quiet() -> UIView {
        let label = UILabel()
        label.text = "Nothing said here yet."
        label.font = Theme.font(16, .regular, like: .callout)
        label.textColor = Theme.faint
        label.textAlignment = .center
        return label
    }

    @objc private func say() {
        let text = field.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        field.text = ""
        textViewDidChange(field)
        Task { @MainActor in
            do {
                var saying: [String: Any] = ["space": self.space.id, "text": text]
                if let post = self.post { saying["post"] = post.id }
                try await AppDelegate.node.call("say", [saying])
                self.load()
            } catch {
                self.field.text = text
                self.textViewDidChange(self.field)
                self.navigationItem.prompt = error.localizedDescription
            }
        }
    }

    /// The person's stickers: the one tapped goes into the line as its code, where the cursor is.
    @objc private func chooseSticker() {
        Task { @MainActor in
            if self.me == nil { self.me = (try? await AppDelegate.node.call("whoami") as? [String: Any])?["did"] as? String }
            guard let me = self.me else { return }
            let picker = StickerPickerViewController(me: me, space: self.space) { [weak self] name in
                guard let self else { return }
                let before = self.field.text ?? ""
                self.field.insertText((before.isEmpty || before.hasSuffix(" ") ? "" : " ") + ":\(name): ")
                self.textViewDidChange(self.field)
            }
            // One was added or removed: the lines that name it show it (or no longer).
            picker.onChanged = { [weak self] in self?.load() }
            self.present(picker, animated: true)
        }
    }

    @objc private func boards() {
        navigationController?.pushViewController(BoardsViewController(space: space), animated: true)
    }

    /// The person's vote on the post: 1 for it, 0 to take that back.
    private func vote(_ value: Int) {
        guard let post else { return }
        Task { @MainActor in
            do {
                let now: Post = try await AppDelegate.node.call("upvote", [["target": post.id, "value": value]])
                self.post = now
                self.head?.show(now)
            } catch {
                self.navigationItem.prompt = error.localizedDescription
            }
        }
    }

    /// The post's head takes the height its text needs, at the table's width.
    private func fitHead() {
        guard let head, table.bounds.width > 0 else { return }
        let fits = head.systemLayoutSizeFitting(CGSize(width: table.bounds.width, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        guard abs(head.frame.height - fits.height) > 0.5 || head.frame.width != table.bounds.width else { return }
        head.frame = CGRect(x: 0, y: 0, width: table.bounds.width, height: fits.height)
        table.tableHeaderView = head
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        fitHead()
    }

    /// The line grows with what is written, up to five lines; then it scrolls.
    func textViewDidChange(_ textView: UITextView) {
        hint.isHidden = !textView.text.isEmpty
        send.isEnabled = !textView.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let wanted = textView.sizeThatFits(CGSize(width: textView.bounds.width, height: .greatestFiniteMagnitude)).height
        let most = (textView.font?.lineHeight ?? 20) * 5 + 22
        textView.isScrollEnabled = wanted > most
        fieldHeight?.constant = max(42, min(wanted, most))
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        switch rows[indexPath.row] {
        case .mark(let text):
            let cell = tableView.dequeueReusableCell(withIdentifier: "mark", for: indexPath) as! MarkCell
            cell.show(text)
            return cell
        case .message(let message):
            let cell = tableView.dequeueReusableCell(withIdentifier: "message", for: indexPath) as! StreamCell
            cell.show(message, group: group)
            // A mini app opens large.
            cell.onOpen = message.widget.map { widget in
                { [weak self] in
                    guard let self else { return }
                    self.navigationController?.pushViewController(ViewHostViewController(.widget(message: message.id), space: self.space.id, title: widget.title), animated: true)
                }
            }
            return cell
        }
    }
}

/// When, between lines of the stream: small, in the middle.
final class MarkCell: UITableViewCell {
    private let label = UILabel()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        label.font = Theme.font(12, .semibold, rounded: true, like: .caption1)
        label.textColor = Theme.faint
        label.textAlignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(label)
        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 18),
            label.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -8),
            label.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(_ text: String) { label.text = text.uppercased() }
}

/// Pictures of messages, read from the node once each (`blob`: the picture whole, which fits what a chat attaches).
enum Pictures {
    private static let kept = NSCache<NSString, UIImage>()

    /// The picture at once, if it was read before in this run.
    static func peek(_ ref: String) -> UIImage? { kept.object(forKey: ref as NSString) }

    static func get(_ ref: String) async -> UIImage? {
        if let image = kept.object(forKey: ref as NSString) { return image }
        guard let answer = try? await AppDelegate.node.call("blob", [ref]) as? [String: Any], let text = answer["data"] as? String, let data = Data(base64Encoded: text), let image = UIImage(data: data) else { return nil }
        kept.setObject(image, forKey: ref as NSString)
        return image
    }
}

/// A mini app in the stream: its sign, its title, what it is and who started it, and that it opens.
final class MiniAppCard: UIView {
    private let title = UILabel()
    private let about = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.surface
        layer.cornerRadius = 20
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = Theme.hairline.cgColor
        let tile = IconTile(symbol: "square.grid.2x2.fill")
        title.font = Theme.font(16, .semibold, rounded: true, like: .headline)
        title.textColor = Theme.ink
        title.numberOfLines = 2
        about.font = Theme.font(13, .regular, like: .footnote)
        about.textColor = Theme.soft
        let texts = UIStackView(arrangedSubviews: [title, about])
        texts.axis = .vertical
        texts.spacing = 2
        let open = UILabel()
        open.text = "Open"
        open.font = Theme.font(14, .bold, rounded: true, like: .subheadline)
        open.textColor = Theme.onColour
        open.textAlignment = .center
        open.backgroundColor = Theme.coral
        open.layer.cornerRadius = 16
        open.clipsToBounds = true
        open.setContentHuggingPriority(.required, for: .horizontal)
        let row = UIStackView(arrangedSubviews: [tile, texts, open])
        row.spacing = 12
        row.alignment = .center
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            tile.widthAnchor.constraint(equalToConstant: 46),
            tile.heightAnchor.constraint(equalToConstant: 46),
            open.widthAnchor.constraint(equalToConstant: 66),
            open.heightAnchor.constraint(equalToConstant: 32),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 12),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -12),
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(_ widget: Message.Widget, by person: String) {
        title.text = widget.title
        about.text = "\(widget.name) · mini app from \(person)"
    }
}

/// A message as a line of the stream: who (in their own colour; an agent with its mark) and what, running on in the
/// same line. Under it a picture. A mini app is its card instead. Reactions at the line's end.
final class StreamCell: UITableViewCell {
    /// Tapped, for a message that opens something (a mini app).
    var onOpen: (() -> Void)?

    private let face = AvatarView()
    private let line = UILabel()
    private let sticker = UIImageView()
    private let picture = UIImageView()
    private let card = MiniAppCard()
    private var pictureSize: [NSLayoutConstraint] = []
    private var stickerSize: [NSLayoutConstraint] = []
    /// What this cell shows: a sticker that is drawn late is put into the same message's line.
    private var current: Message?
    private var cardWidth: NSLayoutConstraint!
    /// The picture this cell waits for: a cell used again for another message takes no late one.
    private var wanted: String?

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        selectionStyle = .none
        backgroundColor = .clear
        line.numberOfLines = 0
        picture.contentMode = .scaleAspectFill
        picture.clipsToBounds = true
        picture.layer.cornerRadius = 16
        picture.layer.cornerCurve = .continuous
        picture.layer.borderWidth = 1
        picture.layer.borderColor = Theme.hairline.cgColor
        picture.backgroundColor = Theme.raised
        card.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped)))

        sticker.contentMode = .scaleAspectFit
        let column = UIStackView(arrangedSubviews: [line, sticker, picture, card])
        column.axis = .vertical
        column.alignment = .leading
        column.spacing = 8
        column.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(column)
        // Whoever wrote it, by their avatar, before their line.
        face.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(face)
        // Only while there is a picture: a hidden one would still take its room.
        pictureSize = [picture.heightAnchor.constraint(equalToConstant: 180), picture.widthAnchor.constraint(equalToConstant: 240)]
        stickerSize = [sticker.heightAnchor.constraint(equalToConstant: Stickers.alone), sticker.widthAnchor.constraint(equalToConstant: Stickers.alone)]
        cardWidth = card.widthAnchor.constraint(equalTo: column.widthAnchor)
        NSLayoutConstraint.activate([
            column.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 4),
            column.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -4),
            face.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 14),
            face.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 3),
            face.widthAnchor.constraint(equalToConstant: 26),
            face.heightAnchor.constraint(equalToConstant: 26),
            column.leadingAnchor.constraint(equalTo: face.trailingAnchor, constant: 9),
            column.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -18),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    @objc private func tapped() { onOpen?() }

    func show(_ message: Message, group: [String: String]) {
        current = message
        let person = message.by.name ?? String(message.by.did.suffix(8))
        var image: String?
        // A message that is one sticker and nothing else shows it large, under its sender's name.
        let alone = message.widget == nil && message.file == nil ? Stickers.alone(message.text, group: group) : nil
        // The stickers this message needs that aren't here yet: one of the group's own is read, a scene is drawn.
        var missing: Set<String> = []
        let drawn = { (name: String) -> UIImage? in
            var image: UIImage?
            if let ref = group[name] { image = Pictures.peek(ref) } else { image = AppDelegate.avatars.stickerIfDrawn(of: message.by.did, agent: message.by.agent, scene: name) }
            if image == nil { missing.insert(name) }
            return image
        }
        face.show(person: message.by.did, agent: message.by.agent, name: person)

        if let widget = message.widget {
            card.show(widget, by: person)
            line.attributedText = nil
        } else {
            let body = Theme.font(16, .regular)
            let small = Theme.font(12, .semibold, rounded: true, like: .caption1)
            let said = NSMutableAttributedString()
            let add = { (text: String, font: UIFont, ink: UIColor) in said.append(NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: ink])) }
            // An agent's line carries its mark before the person's name, as a live chat marks a bot.
            if let agent = message.by.agent { add("✦ \(agent.uppercased())  ", small, Theme.soft) }
            add(person, Theme.font(16, .bold, rounded: true), Theme.name(message.by.did))
            add("  ", body, Theme.ink)
            if let reply = message.replyTo { add("@\(reply.by.name ?? "…") ", Theme.font(16, .semibold), Theme.soft) }
            // What was written, its stickers as small pictures in the line (their room is kept while they are drawn).
            for part in alone == nil ? Stickers.parts(message.text, group: group) : [] {
                switch part {
                case .text(let text):
                    add(text, body, Theme.ink)
                case .sticker(let scene):
                    let attachment = NSTextAttachment()
                    attachment.image = drawn(scene) ?? UIImage()
                    attachment.bounds = CGRect(x: 0, y: -9, width: Stickers.inline, height: Stickers.inline)
                    said.append(NSAttributedString(attachment: attachment))
                }
            }
            if let file = message.file {
                if file.type.hasPrefix("image/"), file.ref.hasPrefix("wblob:") { image = file.ref } else { add((message.text.isEmpty ? "" : "  ") + "\(file.name) · \(ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file))", body, Theme.soft) }
            }
            // Reactions at the line's end, the person's own in coral.
            for reaction in message.reactions ?? [] {
                add("   \(reaction.emoji)\(reaction.count > 1 ? " \(reaction.count)" : "")", small, reaction.mine ? Theme.coral : Theme.soft)
            }
            let spaced = NSMutableParagraphStyle()
            spaced.lineSpacing = 3
            said.addAttribute(.paragraphStyle, value: spaced, range: NSRange(location: 0, length: said.length))
            line.attributedText = said
        }
        line.isHidden = message.widget != nil
        card.isHidden = message.widget == nil
        cardWidth.isActive = message.widget != nil

        sticker.image = alone.flatMap { drawn($0) }
        sticker.isHidden = alone == nil
        if alone == nil { NSLayoutConstraint.deactivate(stickerSize) } else { NSLayoutConstraint.activate(stickerSize) }
        // Drawn now; then this message is shown again, with them.
        if !missing.isEmpty {
            let scenes = missing
            Task { @MainActor in
                var came = false
                for name in scenes {
                    var image: UIImage?
                    if let ref = group[name] { image = await Pictures.get(ref) } else { image = await AppDelegate.avatars.sticker(of: message.by.did, agent: message.by.agent, scene: name) }
                    if image != nil { came = true }
                }
                if came, self.current?.id == message.id { self.show(message, group: group) }
            }
        }

        picture.image = nil
        picture.isHidden = image == nil
        if image == nil { NSLayoutConstraint.deactivate(pictureSize) } else { NSLayoutConstraint.activate(pictureSize) }
        wanted = image
        if let image {
            Task { @MainActor in
                let loaded = await Pictures.get(image)
                if self.wanted == image { self.picture.image = loaded }
            }
        }
    }
}
