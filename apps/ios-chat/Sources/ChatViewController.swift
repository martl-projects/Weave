import PhotosUI
import QuickLook
import UIKit
import UniformTypeIdentifiers
import WeaveNode

/// One chat, a group's or a direct one, as a stream of lines, the way a live chat reads (martl, 10.12.2026: like
/// Twitch's, not the bubbles a phone's messenger has): each line is who, in their own colour, and what, all on the
/// left, close together; the time stands between them where a while went by. What others write comes by itself. A
/// mini app stands open in the stream, its view running where it was sent (martl, 13.12.2026), once its release was
/// approved; before that it is a card that asks. A group's boards are behind the button at the top.
///
/// A line held down offers what can be done with it: a reaction, an answer to it, its text to copy, and to take one's
/// own back. A photo goes out with the button beside the line to write in.
///
/// A post's chat is the same stream under the post itself (its picture, its text, the person's vote): what is talked
/// about stands on top, the talk runs below.
final class ChatViewController: UIViewController, UITableViewDataSource, UITableViewDelegate, UITextViewDelegate, PHPickerViewControllerDelegate, QLPreviewControllerDataSource {
    /// The file that is shown just now (QuickLook asks for it).
    private var shown: URL?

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
    private let photo = UIButton(type: .system)
    /// The message the next one answers, and the strip above the line that says so.
    private var answered: Message?
    private let answering = UIView()
    private let answeringText = UILabel()
    private var answeringHeight: NSLayoutConstraint?
    /// This chat's video on its way out, above the line.
    private let videoBar = VideoSendingBar()
    private var videoHeight: NSLayoutConstraint?
    private var videoWatching: NSObjectProtocol?
    /// The reactions a held line offers.
    private static let quick = ["👍", "❤️", "😂", "🎉"]
    /// The chat's mini apps, each by its message: a view is made once and kept while the chat is open.
    private var minis: [String: MiniAppView] = [:]
    private var me: String?
    /// The group's own stickers: their pictures by name.
    private var group: [String: String] = [:]
    private let send = UIButton(type: .system)
    /// Where the button to send stands while nothing is written: held down it records until it is let go, tapped it
    /// records with the hands free.
    private let mic = UIButton(type: .system)
    private let voiceBar = VoiceBar()
    /// What is being recorded, or was and waits to be sent.
    private var recorder: VoiceRecorder?
    /// The finger is on the button, from where.
    private var held: CGFloat?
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
        if let videoWatching { NotificationCenter.default.removeObserver(videoWatching) }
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
        // A link to here: to the post, or to the group.
        if let post {
            LinkMaker.offer(on: self, to: LinkAim(space: space.id, post: post.id, title: post.title))
        } else if !direct {
            LinkMaker.offer(on: self, to: LinkAim(space: space.id, title: space.name))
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
            head.onLink = { [weak self] link in self.map { Links.open(link, from: $0) } }
            head.work.onStatus = { [weak self] status in self?.work("setIssueStatus", ["issue": post.id, "status": status]) }
            head.work.onTake = { [weak self] in self?.work("claimIssue", ["issue": post.id]) }
            head.work.onChoice = { [weak self] choice in self?.work("vote", ["proposal": post.id, "choice": choice]) }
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

        mic.setImage(UIImage(systemName: "mic.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .medium)), for: .normal)
        mic.tintColor = Theme.soft
        mic.accessibilityLabel = "Record a voice message"
        mic.accessibilityIdentifier = "mic"
        mic.addTarget(self, action: #selector(recordFree), for: .touchUpInside)
        let hold = UILongPressGestureRecognizer(target: self, action: #selector(recordHeld(_:)))
        hold.minimumPressDuration = 0.25
        hold.allowableMovement = .greatestFiniteMagnitude
        mic.addGestureRecognizer(hold)
        mic.translatesAutoresizingMaskIntoConstraints = false
        voiceBar.onDiscard = { [weak self] in self?.discardVoice() }
        voiceBar.translatesAutoresizingMaskIntoConstraints = false

        view.addSubview(table)
        view.addSubview(bar)
        bar.contentView.addSubview(edge)
        stickers.setImage(UIImage(systemName: "face.smiling", withConfiguration: UIImage.SymbolConfiguration(pointSize: 22, weight: .medium)), for: .normal)
        stickers.tintColor = Theme.soft
        stickers.accessibilityLabel = "Stickers"
        stickers.addTarget(self, action: #selector(chooseSticker), for: .touchUpInside)
        stickers.translatesAutoresizingMaskIntoConstraints = false
        bar.contentView.addSubview(stickers)
        photo.setImage(UIImage(systemName: "photo", withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .medium)), for: .normal)
        photo.tintColor = Theme.soft
        photo.accessibilityLabel = "Photo"
        photo.addTarget(self, action: #selector(choosePhoto), for: .touchUpInside)
        photo.translatesAutoresizingMaskIntoConstraints = false
        bar.contentView.addSubview(photo)
        // What is being answered, above the line: who and what, and a way out of it.
        answering.clipsToBounds = true
        answering.translatesAutoresizingMaskIntoConstraints = false
        answeringText.numberOfLines = 1
        answeringText.lineBreakMode = .byTruncatingTail
        answeringText.translatesAutoresizingMaskIntoConstraints = false
        let leave = UIButton(type: .system)
        leave.setImage(UIImage(systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .bold)), for: .normal)
        leave.tintColor = Theme.soft
        leave.accessibilityLabel = "Don't answer"
        leave.addTarget(self, action: #selector(answerNobody), for: .touchUpInside)
        leave.translatesAutoresizingMaskIntoConstraints = false
        answering.addSubview(answeringText)
        answering.addSubview(leave)
        bar.contentView.addSubview(answering)
        let answeringHeight = answering.heightAnchor.constraint(equalToConstant: 0)
        self.answeringHeight = answeringHeight
        videoBar.onStop = { [weak self] in self.map { VideoOutbox.shared.cancel(in: $0.space.id) } }
        videoBar.translatesAutoresizingMaskIntoConstraints = false
        bar.contentView.addSubview(videoBar)
        let videoHeight = videoBar.heightAnchor.constraint(equalToConstant: 0)
        self.videoHeight = videoHeight
        // In a check, a video named by the check goes out when the photo button is held (the photos are another program's).
        if ProcessInfo.processInfo.environment["WEAVE_CHECK_VIDEO"] != nil { photo.addGestureRecognizer(UILongPressGestureRecognizer(target: self, action: #selector(checkVideo(_:)))) }
        bar.contentView.addSubview(field)
        bar.contentView.addSubview(send)
        bar.contentView.addSubview(voiceBar)
        bar.contentView.addSubview(mic)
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
            answering.topAnchor.constraint(equalTo: bar.contentView.topAnchor),
            answering.leadingAnchor.constraint(equalTo: bar.contentView.leadingAnchor, constant: 18),
            answering.trailingAnchor.constraint(equalTo: bar.contentView.trailingAnchor, constant: -10),
            answeringHeight,
            answeringText.leadingAnchor.constraint(equalTo: answering.leadingAnchor),
            answeringText.topAnchor.constraint(equalTo: answering.topAnchor, constant: 10),
            answeringText.trailingAnchor.constraint(equalTo: leave.leadingAnchor, constant: -8),
            leave.trailingAnchor.constraint(equalTo: answering.trailingAnchor),
            leave.centerYAnchor.constraint(equalTo: answeringText.centerYAnchor),
            leave.widthAnchor.constraint(equalToConstant: 32),
            leave.heightAnchor.constraint(equalToConstant: 32),
            videoBar.topAnchor.constraint(equalTo: answering.bottomAnchor),
            videoBar.leadingAnchor.constraint(equalTo: answering.leadingAnchor),
            videoBar.trailingAnchor.constraint(equalTo: answering.trailingAnchor),
            videoHeight,
            field.topAnchor.constraint(equalTo: videoBar.bottomAnchor, constant: 8),
            field.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -8),
            photo.leadingAnchor.constraint(equalTo: bar.contentView.leadingAnchor, constant: 8),
            photo.bottomAnchor.constraint(equalTo: field.bottomAnchor, constant: -3),
            photo.widthAnchor.constraint(equalToConstant: 34),
            photo.heightAnchor.constraint(equalToConstant: 36),
            stickers.leadingAnchor.constraint(equalTo: photo.trailingAnchor, constant: 2),
            stickers.bottomAnchor.constraint(equalTo: field.bottomAnchor, constant: -3),
            stickers.widthAnchor.constraint(equalToConstant: 34),
            stickers.heightAnchor.constraint(equalToConstant: 36),
            field.leadingAnchor.constraint(equalTo: stickers.trailingAnchor, constant: 6),
            field.trailingAnchor.constraint(equalTo: send.leadingAnchor, constant: -8),
            fieldHeight,
            send.trailingAnchor.constraint(equalTo: bar.contentView.trailingAnchor, constant: -14),
            send.bottomAnchor.constraint(equalTo: field.bottomAnchor, constant: -3),
            send.widthAnchor.constraint(equalToConstant: 36),
            send.heightAnchor.constraint(equalToConstant: 36),
            mic.centerXAnchor.constraint(equalTo: send.centerXAnchor),
            mic.centerYAnchor.constraint(equalTo: send.centerYAnchor),
            mic.widthAnchor.constraint(equalToConstant: 44),
            mic.heightAnchor.constraint(equalToConstant: 42),
            voiceBar.leadingAnchor.constraint(equalTo: bar.contentView.leadingAnchor, constant: 12),
            voiceBar.trailingAnchor.constraint(equalTo: field.trailingAnchor),
            voiceBar.bottomAnchor.constraint(equalTo: field.bottomAnchor),
            voiceBar.heightAnchor.constraint(equalToConstant: 42),
            hint.leadingAnchor.constraint(equalTo: field.leadingAnchor, constant: 17),
            hint.topAnchor.constraint(equalTo: field.topAnchor, constant: 11),
        ])

        showButtons()
        // Something of this chat came (a message, a reaction): read again.
        watching = NotificationCenter.default.addObserver(forName: .weaveEvent, object: nil, queue: .main) { [weak self] note in
            guard let self, let scope = note.userInfo?["scope"] as? String, scope.hasSuffix(self.space.id) else { return }
            self.load()
        }
        // This chat's video got further, went out or failed.
        videoWatching = NotificationCenter.default.addObserver(forName: VideoOutbox.changed, object: nil, queue: .main) { [weak self] note in
            guard let self, note.object as? String == self.space.id else { return }
            self.showVideo()
        }
        showVideo()
        // The keyboard comes: the stream's end stays in sight above it.
        keyboard = NotificationCenter.default.addObserver(forName: UIResponder.keyboardDidShowNotification, object: nil, queue: .main) { [weak self] _ in self?.toEnd(animated: true) }
        load()
    }

    /// Back from somewhere (a mini app's approval, say): what changed there shows here.
    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if isViewLoaded, !rows.isEmpty { load() }
    }

    /// Away from here: a recording stops and waits to be sent; gone back to the list, it is thrown away.
    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if isMovingFromParent {
            discardVoice()
            VoicePlayer.shared.stop()
        } else if recorder?.recording == true {
            recorder?.stop()
            voiceWaits()
        }
    }

    private func grew0(_ now: Int) -> Bool { now != count || now == 0 }

    /// The person has this open: the chat, the group's talk or the post's is seen (as the computer says it too).
    private func sayRead() {
        var seen: [String: Any] = ["space": space.id]
        if let post { seen["view"] = "post"; seen["name"] = post.id } else if direct { seen["view"] = "all" } else { seen["view"] = "channel"; seen["name"] = "general" }
        Task { _ = try? await AppDelegate.node.call("seen", [seen]) }
        AppDelegate.clearNotifications(of: space.id)
    }

    /// Each mini app of the chat has its view, told what its state is now; those of messages that are gone go too.
    private func keepMinis(for messages: [Message]) {
        var there: Set<String> = []
        for message in messages {
            guard let widget = message.widget else { continue }
            there.insert(message.id)
            let mini = minis[message.id] ?? {
                let made = MiniAppView(message: message.id)
                made.onOpen = { [weak self] in
                    guard let self else { return }
                    self.navigationController?.pushViewController(ViewHostViewController(.widget(message: message.id), space: self.space.id, title: widget.title), animated: true)
                }
                // It opened (or closed): its line takes its new height.
                made.onResize = { [weak self] in
                    guard let self else { return }
                    UIView.performWithoutAnimation {
                        self.table.beginUpdates()
                        self.table.endUpdates()
                    }
                }
                minis[message.id] = made
                return made
            }()
            mini.show(widget, by: message.by.name ?? String(message.by.did.suffix(8)))
            mini.refresh(me: me)
        }
        for gone in minis.keys where !there.contains(gone) { minis[gone] = nil }
    }

    private func load() {
        Task { @MainActor in
            do {
                if self.me == nil { self.me = (try? await AppDelegate.node.call("whoami") as? [String: Any])?["did"] as? String }
                let wasAtEnd = self.rows.isEmpty || (self.table.indexPathsForVisibleRows?.last?.row ?? 0) >= self.rows.count - 2
                // A post's chat is asked for by the post.
                var asking: [Any] = [self.space.id]
                if let post = self.post { asking.append(["post": post.id]) }
                let messages: [Message] = try await AppDelegate.node.call("messages", asking)
                // The post may have changed too (a vote, an edit).
                if let id = self.post?.id, let now: Post = try? await AppDelegate.node.call("post", [id]) {
                    self.post = now
                    self.head?.show(now)
                    await self.showWork()
                    self.fitHead()
                }
                let own = await Stickers.ofGroup(self.space.id)
                self.group = Dictionary(own.map { ($0.name, $0.image) }, uniquingKeysWith: { first, _ in first })
                // Read, as far as this screen shows it: what waited here no longer does.
                if grew0(messages.count), self.viewIfLoaded?.window != nil { self.sayRead() }
                let grew = messages.count != self.count
                self.count = messages.count
                self.rows = Self.laidOut(messages)
                self.keepMinis(for: messages)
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
        if recorder != nil { return sendVoice() }
        let text = field.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        field.text = ""
        textViewDidChange(field)
        let answered = self.answered
        answer(nil)
        Task { @MainActor in
            do {
                var saying: [String: Any] = ["space": self.space.id, "text": text]
                if let post = self.post { saying["post"] = post.id }
                if let answered { saying["replyTo"] = answered.id }
                try await AppDelegate.node.call("say", [saying])
                self.load()
            } catch {
                self.field.text = text
                self.textViewDidChange(self.field)
                if self.answered == nil { self.answer(answered) }
                self.tell(error)
            }
        }
    }

    /// A problem, said where the person sees it.
    private func tell(_ error: Error) {
        let say = UIAlertController(title: nil, message: error.localizedDescription, preferredStyle: .alert)
        say.addAction(UIAlertAction(title: "OK", style: .default))
        present(say, animated: true)
    }

    // MARK: - What a line offers when held

    /// The next message answers this one (or none): the strip above the line says whom and what.
    private func answer(_ message: Message?) {
        answered = message
        if let message {
            let said = NSMutableAttributedString(string: "Answering ", attributes: [.font: Theme.font(13, .regular, like: .footnote), .foregroundColor: Theme.soft])
            said.append(NSAttributedString(string: message.by.name ?? String(message.by.did.suffix(8)), attributes: [.font: Theme.font(13, .bold, rounded: true, like: .footnote), .foregroundColor: Theme.name(message.by.did)]))
            let what = message.text.isEmpty ? (message.file?.brief ?? message.widget?.title ?? "") : LinkText.plain(message.text)
            said.append(NSAttributedString(string: "  " + what.replacingOccurrences(of: "\n", with: " "), attributes: [.font: Theme.font(13, .regular, like: .footnote), .foregroundColor: Theme.soft]))
            answeringText.attributedText = said
        }
        answeringHeight?.constant = message == nil ? 0 : 34
        answering.isHidden = message == nil
        view.layoutIfNeeded()
    }

    @objc private func answerNobody() { answer(nil) }

    /// An emoji as a picture, for the row of reactions in a held line's menu.
    private static func picture(of emoji: String) -> UIImage {
        let size = CGSize(width: 30, height: 30)
        return UIGraphicsImageRenderer(size: size).image { _ in
            let drawn = NSAttributedString(string: emoji, attributes: [.font: UIFont.systemFont(ofSize: 24)])
            let fits = drawn.size()
            drawn.draw(at: CGPoint(x: (size.width - fits.width) / 2, y: (size.height - fits.height) / 2))
        }.withRenderingMode(.alwaysOriginal)
    }

    private func message(at indexPath: IndexPath) -> Message? {
        guard indexPath.row < rows.count, case .message(let message) = rows[indexPath.row] else { return nil }
        return message
    }

    /// The person's reaction to a message: put on it, or taken off where it was on.
    private func react(to message: Message, with emoji: String) {
        let mine = (message.reactions ?? []).contains { $0.emoji == emoji && $0.mine }
        Task { @MainActor in
            do {
                try await AppDelegate.node.call("react", [["target": message.id, "emoji": emoji, "on": !mine]])
                self.load()
            } catch {
                self.tell(error)
            }
        }
    }

    /// One's own message, taken back: asked once, since it is gone for everyone.
    private func takeBack(_ message: Message) {
        let ask = UIAlertController(title: "Delete this message?", message: "It is removed for everyone in the chat.", preferredStyle: .alert)
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        ask.addAction(UIAlertAction(title: "Delete", style: .destructive) { [weak self] _ in
            Task { @MainActor in
                do {
                    try await AppDelegate.node.call("deleteMessage", [["message": message.id]])
                    self?.load()
                } catch {
                    self?.tell(error)
                }
            }
        })
        present(ask, animated: true)
    }

    func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath, point: CGPoint) -> UIContextMenuConfiguration? {
        guard let message = message(at: indexPath) else { return nil }
        return UIContextMenuConfiguration(identifier: message.id as NSString, previewProvider: nil) { [weak self] _ in
            guard let self else { return nil }
            // The reactions in a row on top; the person's own are marked, and a tap takes them off again.
            let reactions = UIMenu(options: .displayInline, children: Self.quick.map { emoji in
                let mine = (message.reactions ?? []).contains { $0.emoji == emoji && $0.mine }
                return UIAction(title: emoji, image: Self.picture(of: emoji), state: mine ? .on : .off) { [weak self] _ in self?.react(to: message, with: emoji) }
            })
            if #available(iOS 16.0, *) { reactions.preferredElementSize = .small }
            var more: [UIMenuElement] = [UIAction(title: "Reply", image: UIImage(systemName: "arrowshape.turn.up.left")) { [weak self] _ in
                self?.answer(message)
                self?.field.becomeFirstResponder()
            }]
            if !message.text.isEmpty {
                more.append(UIAction(title: "Copy", image: UIImage(systemName: "doc.on.doc")) { _ in UIPasteboard.general.string = message.text })
            }
            if let link = Links.first(message.text) {
                more.append(UIAction(title: "Copy link", image: UIImage(systemName: "link")) { _ in UIPasteboard.general.string = link })
            }
            if message.by.did == self.me, message.by.agent == nil {
                more.append(UIAction(title: "Delete", image: UIImage(systemName: "trash"), attributes: .destructive) { [weak self] _ in self?.takeBack(message) })
            }
            return UIMenu(children: [reactions, UIMenu(options: .displayInline, children: more)])
        }
    }

    /// The held line lifts on the chat's own ground: its cell is clear, and would show through.
    private func lifted(_ configuration: UIContextMenuConfiguration) -> UITargetedPreview? {
        guard let id = configuration.identifier as? String,
              let row = rows.firstIndex(where: { if case .message(let message) = $0 { return message.id == id } else { return false } }),
              let cell = table.cellForRow(at: IndexPath(row: row, section: 0)) else { return nil }
        let look = UIPreviewParameters()
        look.backgroundColor = Theme.ground
        look.visiblePath = UIBezierPath(roundedRect: cell.bounds.insetBy(dx: 6, dy: 0), cornerRadius: 14)
        return UITargetedPreview(view: cell, parameters: look)
    }

    func tableView(_ tableView: UITableView, previewForHighlightingContextMenuWithConfiguration configuration: UIContextMenuConfiguration) -> UITargetedPreview? { lifted(configuration) }

    func tableView(_ tableView: UITableView, previewForDismissingContextMenuWithConfiguration configuration: UIContextMenuConfiguration) -> UITargetedPreview? { lifted(configuration) }

    // MARK: - A photo

    @objc private func choosePhoto() {
        var choice = PHPickerConfiguration()
        choice.filter = .any(of: [.images, .videos])
        choice.selectionLimit = 1
        // As it is, not made to fit first: the app makes a video smaller itself.
        choice.preferredAssetRepresentationMode = .current
        let photos = PHPickerViewController(configuration: choice)
        photos.delegate = self
        present(photos, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let chosen = results.first?.itemProvider else { return }
        if chosen.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
            // The file is lent for this call only: a copy of ours goes on.
            chosen.loadFileRepresentation(forTypeIdentifier: UTType.movie.identifier) { [weak self] url, _ in
                guard let url else { return }
                let copy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + (url.pathExtension.isEmpty ? "mov" : url.pathExtension))
                guard (try? FileManager.default.copyItem(at: url, to: copy)) != nil else { return }
                DispatchQueue.main.async { self?.send(video: copy) }
            }
            return
        }
        guard chosen.canLoadObject(ofClass: UIImage.self) else { return }
        chosen.loadObject(ofClass: UIImage.self) { [weak self] object, _ in
            guard let image = object as? UIImage else { return }
            DispatchQueue.main.async { self?.send(photo: image) }
        }
    }

    /// A photo as a chat's picture: at most 1600 points a side, as a JPEG, which a phone's network carries.
    private static func prepared(_ image: UIImage) -> Data? {
        let longest = max(image.size.width, image.size.height)
        let scale = min(1, 1600 / max(longest, 1))
        let size = CGSize(width: max(1, image.size.width * scale), height: max(1, image.size.height * scale))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.82) { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    }

    /// The photo goes out as a message of its own, with what stands in the line as its words.
    private func send(photo image: UIImage) {
        guard let data = Self.prepared(image) else { return }
        let text = field.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let answered = self.answered
        field.text = ""
        textViewDidChange(field)
        answer(nil)
        photo.isEnabled = false
        Task { @MainActor in
            defer { self.photo.isEnabled = true }
            do {
                guard let file = try await AppDelegate.node.call("putFile", [["data": data.base64EncodedString(), "name": "photo.jpg", "type": "image/jpeg"]]) as? [String: Any] else { return }
                var saying: [String: Any] = ["space": self.space.id, "text": text, "file": file]
                if let post = self.post { saying["post"] = post.id }
                if let answered { saying["replyTo"] = answered.id }
                try await AppDelegate.node.call("say", [saying])
                self.load()
            } catch {
                if self.field.text.isEmpty {
                    self.field.text = text
                    self.textViewDidChange(self.field)
                }
                self.tell(error)
            }
        }
    }

    // MARK: - A video

    @objc private func checkVideo(_ press: UILongPressGestureRecognizer) {
        guard press.state == .began, let path = ProcessInfo.processInfo.environment["WEAVE_CHECK_VIDEO"] else { return }
        let copy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
        guard (try? FileManager.default.copyItem(at: URL(fileURLWithPath: path), to: copy)) != nil else { return }
        send(video: copy)
    }

    /// The video goes out as a message of its own, with what stands in the line as its words: once it is made smaller
    /// and is where the others get it from (VideoOutbox), which the strip above the line follows.
    private func send(video url: URL) {
        guard VideoOutbox.shared.state(in: space.id)?.failed != nil || VideoOutbox.shared.state(in: space.id) == nil else {
            try? FileManager.default.removeItem(at: url)
            let say = UIAlertController(title: nil, message: "A video is on its way already. The next one can go once it is sent.", preferredStyle: .alert)
            say.addAction(UIAlertAction(title: "OK", style: .default))
            present(say, animated: true)
            return
        }
        VideoOutbox.shared.cancel(in: space.id)
        let text = field.text.trimmingCharacters(in: .whitespacesAndNewlines)
        var saying: [String: Any] = ["space": space.id, "text": text]
        if let post { saying["post"] = post.id }
        if let answered { saying["replyTo"] = answered.id }
        field.text = ""
        textViewDidChange(field)
        answer(nil)
        VideoOutbox.shared.send(url, in: space.id, saying: saying)
    }

    /// The strip above the line, as this chat's video stands; gone once it is sent, and the chat is read again.
    private func showVideo() {
        let sending = VideoOutbox.shared.state(in: space.id)
        let shown = (videoHeight?.constant ?? 0) > 0
        if let sending { videoBar.show(sending) }
        videoHeight?.constant = sending == nil ? 0 : sending?.failed == nil ? 40 : 76
        if shown, sending == nil { load() }
    }

    // MARK: - A voice message

    /// The button at the line's end: to send what is written or recorded, or to record.
    private func showButtons() {
        let written = !field.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        mic.isHidden = recorder == nil ? written : held == nil
        send.isHidden = !mic.isHidden
        send.isEnabled = written || recorder != nil
        voiceBar.isHidden = recorder == nil
        for other in [field, photo, stickers] { other.alpha = recorder == nil ? 1 : 0 }
        mic.tintColor = held == nil ? Theme.soft : Theme.coral
        mic.transform = held == nil ? .identity : CGAffineTransform(scaleX: 1.35, y: 1.35)
    }

    @objc private func recordFree() { record() }

    /// Held down: recorded until it is let go, and sent then; slid far enough to the left it is thrown away.
    @objc private func recordHeld(_ hold: UILongPressGestureRecognizer) {
        let x = hold.location(in: view).x
        switch hold.state {
        case .began:
            held = x
            record()
        case .changed:
            guard let from = held, recorder != nil else { return }
            let part = max(0, min(1, (from - x) / 110))
            voiceBar.slid(part)
            if part == 1 {
                discardVoice()
                UIImpactFeedbackGenerator(style: .rigid).impactOccurred()
            }
        case .ended:
            // Thrown away before, or never begun (iOS asked whether it may).
            guard held != nil else { return }
            held = nil
            if recorder != nil { sendVoice() } else { showButtons() }
        default:
            guard held != nil else { return }
            held = nil
            if recorder != nil {
                recorder?.stop()
                voiceWaits()
            }
            showButtons()
        }
    }

    private func record() {
        guard recorder == nil else { return }
        VoiceRecorder.allowed { [weak self] yes, asked in
            guard let self else { return }
            guard yes else {
                self.held = nil
                self.showButtons()
                return self.askForMicrophone()
            }
            // iOS's question took the finger off the button: the next time it records.
            if asked {
                self.held = nil
                return self.showButtons()
            }
            let recorder = VoiceRecorder()
            recorder.onTick = { [weak self] seconds, loud in self?.voiceBar.tick(seconds, loud) }
            recorder.onStopped = { [weak self] in self?.voiceWaits() }
            do {
                try recorder.start()
            } catch {
                self.held = nil
                self.showButtons()
                return self.tell(error)
            }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            self.recorder = recorder
            self.voiceBar.begin(held: self.held != nil)
            self.showButtons()
        }
    }

    /// It stopped by itself: there to send or to throw away.
    private func voiceWaits() {
        held = nil
        voiceBar.waits()
        showButtons()
    }

    private func discardVoice() {
        held = nil
        recorder?.discard()
        recorder = nil
        showButtons()
    }

    /// What was recorded goes out as a message of its own. If that fails it stays, to try again.
    private func sendVoice() {
        guard let recorder else { return }
        recorder.stop()
        // A tap by mistake, not a word said.
        guard recorder.seconds >= 0.7, let data = try? Data(contentsOf: recorder.url), !data.isEmpty else { return discardVoice() }
        voiceWaits()
        send.isEnabled = false
        let answered = self.answered
        let name = Message.Attachment.voiceName(seconds: max(1, Int(recorder.seconds.rounded())))
        Task { @MainActor in
            do {
                guard let file = try await AppDelegate.node.call("putFile", [["data": data.base64EncodedString(), "name": name, "type": "audio/mp4"]]) as? [String: Any] else { return }
                var saying: [String: Any] = ["space": self.space.id, "text": "", "file": file]
                if let post = self.post { saying["post"] = post.id }
                if let answered { saying["replyTo"] = answered.id }
                try await AppDelegate.node.call("say", [saying])
                self.answer(nil)
                self.discardVoice()
                self.load()
            } catch {
                Log.say("chat [voice] not sent: \(error.localizedDescription)")
                self.showButtons()
                self.tell(error)
            }
        }
    }

    /// The microphone was refused before: only the phone's settings can change that.
    private func askForMicrophone() {
        let ask = UIAlertController(title: "Weave Chat may not use the microphone", message: "Allow it in Settings to record voice messages.", preferredStyle: .alert)
        ask.addAction(UIAlertAction(title: "Not now", style: .cancel))
        ask.addAction(UIAlertAction(title: "Settings", style: .default) { _ in
            if let settings = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(settings) }
        })
        present(ask, animated: true)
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

    /// What the post is beyond a post (an issue's state, a proposal's votes), as the node says it now.
    private func showWork() async {
        guard let post, let head else { return }
        var issue: IssueFacts?
        var proposal: ProposalFacts?
        if post.type == "issue", let all: [IssueFacts] = try? await AppDelegate.node.call("issues", [space.id]) { issue = all.first { $0.id == post.id } }
        if post.type == "proposal", let all: [ProposalFacts] = try? await AppDelegate.node.call("proposals", [space.id]) { proposal = all.first { $0.id == post.id } }
        head.work.show(issue: issue, proposal: proposal)
    }

    /// Something done about the issue or the proposal: said to the node, and shown as it stands then.
    private func work(_ method: String, _ input: [String: Any]) {
        Task { @MainActor in
            do {
                _ = try await AppDelegate.node.call(method, [input])
                await self.showWork()
                self.fitHead()
            } catch {
                self.tell(error)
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
        showButtons()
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
            cell.show(message, group: group, mini: minis[message.id])
            cell.onPicture = { [weak self] image in self?.present(PictureViewController(image), animated: true) }
            cell.onFile = { [weak self] file in self?.tapped(file) }
            cell.onVideo = { [weak self] file in self.map { Video.play(file, from: $0) } }
            cell.onLink = { [weak self] link in self.map { Links.open(link, from: $0) } }
            return cell
        }
    }

    /// A file's line was tapped: one that is here opens, one on its way stops, any other is brought and then opens
    /// (if the person is still in this chat, with nothing else in front).
    private func tapped(_ file: Message.Attachment) {
        switch ChatFiles.shared.state(of: file) {
        case .here(let url):
            open(url)
        case .coming:
            ChatFiles.shared.stop(file)
        case .away, .failed:
            ChatFiles.shared.bring(file) { [weak self] url in
                guard let self, self.view.window != nil, self.presentedViewController == nil else { return }
                self.open(url)
            }
        }
    }

    /// The file as iOS shows it (a video plays, a PDF reads), with its own way to share and save.
    private func open(_ url: URL) {
        shown = url
        let preview = QLPreviewController()
        preview.dataSource = self
        present(preview, animated: true)
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { shown == nil ? 0 : 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { (shown ?? URL(fileURLWithPath: "/")) as NSURL }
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

/// A mini app where it was sent: open, its view running in the stream at the height it asks for, under a head that
/// says what it is and opens it large. Before its release was approved on this phone nothing of it runs: then it is
/// its card, which leads to the question. What its view does is signed by the person, as in the large one.
final class MiniAppView: UIView {
    let message: String
    /// Large: the whole screen for it (and, before it was approved, the question).
    var onOpen: (() -> Void)?
    /// It is open now, or no longer: whoever shows it gives it its room.
    var onResize: (() -> Void)?

    private let card = MiniAppCard()
    private let panel = UIView()
    private let name = UILabel()
    private let holder = UIView()
    private var frameView: WeaveFrameView?
    /// The release whose view runs in the frame: another one loads anew.
    private var shown: String?
    private var tall: NSLayoutConstraint!
    private var asking = 0

    init(message: String) {
        self.message = message
        super.init(frame: .zero)
        card.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(open)))
        panel.backgroundColor = Theme.surface
        panel.layer.cornerRadius = 20
        panel.layer.cornerCurve = .continuous
        panel.layer.borderWidth = 1
        panel.layer.borderColor = Theme.hairline.cgColor
        panel.clipsToBounds = true
        panel.isHidden = true
        name.font = Theme.font(13, .semibold, rounded: true, like: .footnote)
        name.textColor = Theme.soft
        let large = UIImageView(image: UIImage(systemName: "arrow.up.left.and.arrow.down.right", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold)))
        large.tintColor = Theme.soft
        large.setContentHuggingPriority(.required, for: .horizontal)
        let head = UIStackView(arrangedSubviews: [name, large])
        head.spacing = 8
        head.alignment = .center
        head.isLayoutMarginsRelativeArrangement = true
        head.layoutMargins = UIEdgeInsets(top: 9, left: 14, bottom: 9, right: 14)
        head.isAccessibilityElement = true
        head.accessibilityTraits = .button
        head.accessibilityLabel = "Open large"
        head.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(open)))
        let edge = UIView()
        edge.backgroundColor = Theme.hairline
        holder.accessibilityIdentifier = "mini"
        let inside = UIStackView(arrangedSubviews: [head, edge, holder])
        inside.axis = .vertical
        inside.translatesAutoresizingMaskIntoConstraints = false
        panel.addSubview(inside)
        let both = UIStackView(arrangedSubviews: [card, panel])
        both.axis = .vertical
        both.translatesAutoresizingMaskIntoConstraints = false
        addSubview(both)
        tall = holder.heightAnchor.constraint(equalToConstant: 200)
        // Just under required: the line's height is the table's to settle while it changes.
        tall.priority = UILayoutPriority(999)
        NSLayoutConstraint.activate([
            edge.heightAnchor.constraint(equalToConstant: 1 / UIScreen.main.scale),
            tall,
            inside.topAnchor.constraint(equalTo: panel.topAnchor),
            inside.bottomAnchor.constraint(equalTo: panel.bottomAnchor),
            inside.leadingAnchor.constraint(equalTo: panel.leadingAnchor),
            inside.trailingAnchor.constraint(equalTo: panel.trailingAnchor),
            both.topAnchor.constraint(equalTo: topAnchor),
            both.bottomAnchor.constraint(equalTo: bottomAnchor),
            both.leadingAnchor.constraint(equalTo: leadingAnchor),
            both.trailingAnchor.constraint(equalTo: trailingAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    @objc private func open() { onOpen?() }

    func show(_ widget: Message.Widget, by person: String) {
        card.show(widget, by: person)
        name.text = "\(widget.title) · \(widget.name)"
        // As tall as it asks, within what a line of a chat can be.
        tall.constant = CGFloat(min(max(widget.height ?? 200, 80), 520))
    }

    /// What the node says of it now: its view with its state where it may run, its card where not (yet).
    func refresh(me: String?) {
        asking += 1
        let asked = asking
        Task { @MainActor in
            let node = AppDelegate.node
            guard let info = try? await node.call("widgetView", [["message": self.message]]) as? [String: Any], asked == self.asking else { return }
            guard info["problem"] == nil || info["problem"] is NSNull, info["approved"] as? Bool == true, info["site"] as? Bool == true, let release = info["view"] as? String else { return self.close() }
            do {
                if self.frameView == nil || self.shown != release {
                    let base = try await node.viewBase(release)
                    guard asked == self.asking else { return }
                    self.frameView?.removeFromSuperview()
                    let frame = WeaveFrameView(node: node, base: base)
                    frame.act = { [weak self] name, input in
                        guard let self else { return }
                        try await AppDelegate.node.call("widgetAction", [["message": self.message, "action": name, "input": input]])
                        self.refresh(me: me)
                    }
                    frame.translatesAutoresizingMaskIntoConstraints = false
                    self.holder.addSubview(frame)
                    NSLayoutConstraint.activate([frame.topAnchor.constraint(equalTo: self.holder.topAnchor), frame.bottomAnchor.constraint(equalTo: self.holder.bottomAnchor), frame.leadingAnchor.constraint(equalTo: self.holder.leadingAnchor), frame.trailingAnchor.constraint(equalTo: self.holder.trailingAnchor)])
                    self.frameView = frame
                    self.shown = release
                }
                self.frameView?.show(["weave": "view", "state": info["state"] ?? NSNull(), "actions": info["actions"] ?? [Any](), "widget": ["id": info["id"] ?? "", "title": info["title"] ?? ""], "me": ["did": me ?? ""], "can": WeaveFrameView.can(tilt: info["tilt"] as? Bool == true)])
                if self.panel.isHidden {
                    self.panel.isHidden = false
                    self.card.isHidden = true
                    self.onResize?()
                }
            } catch {
                self.close()
            }
        }
    }

    /// Its card again: nothing of it runs.
    private func close() {
        frameView?.removeFromSuperview()
        frameView = nil
        shown = nil
        guard card.isHidden else { return }
        card.isHidden = false
        panel.isHidden = true
        onResize?()
    }
}

/// A message as a line of the stream: who (in their own colour; an agent with its mark) and what, running on in the
/// same line. Under it a picture. A mini app is its view instead (MiniAppView). Reactions at the line's end.
final class StreamCell: UITableViewCell {
    /// Its picture was tapped: shown large.
    var onPicture: ((UIImage) -> Void)?
    /// Its file was tapped: brought, stopped or opened.
    var onFile: ((Message.Attachment) -> Void)?
    /// Its video was tapped: played.
    var onVideo: ((Message.Attachment) -> Void)?
    /// A link in it was tapped, or the card of one.
    var onLink: ((String) -> Void)? { didSet { line.onLink = onLink } }
    /// Where the first of its Weave links leads.
    private let link = LinkCard()

    /// A file that isn't a picture: its name and size, and how far it has come.
    private let fileRow = UIButton(type: .system)
    private let voiceRow = VoiceRow()
    private let videoRow = VideoRow()
    private let face = AvatarView()
    private let line = LinkLabel()
    private let sticker = UIImageView()
    private let picture = UIImageView()
    /// Where a mini app's view stands, which the chat keeps and lends to the line that shows it.
    private let card = UIView()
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
        picture.isAccessibilityElement = true
        picture.accessibilityLabel = "Picture"
        picture.isUserInteractionEnabled = true
        picture.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(pictureTapped)))

        fileRow.addTarget(self, action: #selector(fileTapped), for: .touchUpInside)
        videoRow.addTarget(self, action: #selector(videoTapped), for: .touchUpInside)
        NotificationCenter.default.addObserver(self, selector: #selector(fileChanged(_:)), name: ChatFiles.changed, object: nil)

        link.addTarget(self, action: #selector(linkTapped), for: .touchUpInside)
        sticker.contentMode = .scaleAspectFit
        let column = UIStackView(arrangedSubviews: [line, link, voiceRow, videoRow, fileRow, sticker, picture, card])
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
        // Just under required: a hidden one takes no room in its stack.
        let wide = link.widthAnchor.constraint(equalTo: column.widthAnchor)
        wide.priority = UILayoutPriority(999)
        NSLayoutConstraint.activate([
            wide,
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

    @objc private func pictureTapped() {
        if let image = picture.image { onPicture?(image) }
    }

    @objc private func linkTapped() {
        if let text = current?.text, let link = LinkCard.link(in: text) { onLink?(link) }
    }

    /// The file this line offers: any that isn't shown as a picture.
    private var offered: Message.Attachment? {
        guard let file = current?.file, file.voiceSeconds == nil, !file.isVideo, !(file.type.hasPrefix("image/") && file.ref.hasPrefix("wblob:")) else { return nil }
        return file
    }

    @objc private func videoTapped() {
        if let file = videoRow.file { onVideo?(file) }
    }

    @objc private func fileTapped() {
        if let file = offered { onFile?(file) }
    }

    @objc private func fileChanged(_ note: Notification) {
        if let file = current?.file, note.object as? String == file.ref { showFile() }
    }

    /// The file's row as it stands: to bring, on its way (a tap stops it), here to open, or what went wrong.
    private func showFile() {
        voiceRow.show(current?.file.flatMap { $0.voiceSeconds == nil ? nil : $0 })
        videoRow.show(current?.file.flatMap { $0.isVideo ? $0 : nil })
        guard let file = offered else {
            fileRow.isHidden = true
            return
        }
        let size = ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)
        var symbol = "arrow.down.circle"
        var about = size
        var state = "to bring"
        switch ChatFiles.shared.state(of: file) {
        case .away:
            break
        case .coming(let done):
            symbol = "stop.circle"
            about = "\(Int(done * 100)) % of \(size)"
            state = "coming"
        case .here:
            symbol = file.type.hasPrefix("video/") ? "play.circle" : "doc"
            about = "\(size) · Open"
            state = "here"
        case .failed(let why):
            symbol = "arrow.clockwise.circle"
            about = "\(why) · Try again"
            state = "failed"
        }
        var look = UIButton.Configuration.gray()
        look.image = UIImage(systemName: symbol)
        look.imagePadding = 10
        look.title = file.name
        look.subtitle = about
        look.titleLineBreakMode = .byTruncatingMiddle
        look.cornerStyle = .large
        look.baseForegroundColor = Theme.ink
        look.contentInsets = NSDirectionalEdgeInsets(top: 9, leading: 12, bottom: 9, trailing: 14)
        fileRow.configuration = look
        fileRow.isHidden = false
        fileRow.accessibilityLabel = "File \(file.name)"
        fileRow.accessibilityValue = state
    }

    func show(_ message: Message, group: [String: String], mini: MiniAppView? = nil) {
        // The mini app's own view into this line (and out of the one that had it), or nothing.
        for old in card.subviews where old !== mini { old.removeFromSuperview() }
        if let mini, mini.superview !== card {
            mini.removeFromSuperview()
            mini.translatesAutoresizingMaskIntoConstraints = false
            card.addSubview(mini)
            NSLayoutConstraint.activate([mini.topAnchor.constraint(equalTo: card.topAnchor), mini.bottomAnchor.constraint(equalTo: card.bottomAnchor), mini.leadingAnchor.constraint(equalTo: card.leadingAnchor), mini.trailingAnchor.constraint(equalTo: card.trailingAnchor)])
        }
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

        if message.widget != nil {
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
                    said.append(Links.marked(text, font: body, ink: Theme.ink))
                case .sticker(let scene):
                    let attachment = NSTextAttachment()
                    attachment.image = drawn(scene) ?? UIImage()
                    attachment.bounds = CGRect(x: 0, y: -9, width: Stickers.inline, height: Stickers.inline)
                    said.append(NSAttributedString(attachment: attachment))
                }
            }
            if let file = message.file {
                // A picture shows under the line; any other file has a row of its own to tap (showFile).
                if file.type.hasPrefix("image/"), file.ref.hasPrefix("wblob:") { image = file.ref }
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
        link.show(message.widget == nil ? LinkCard.link(in: message.text) : nil)
        showFile()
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

/// A picture of the chat, large: the whole screen, to pinch closer and to move; a tap or the button closes it.
final class PictureViewController: UIViewController, UIScrollViewDelegate {
    private let image: UIImage
    private let scroll = UIScrollView()
    private let shown = UIImageView()

    init(_ image: UIImage) {
        self.image = image
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
        modalTransitionStyle = .crossDissolve
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        scroll.delegate = self
        scroll.maximumZoomScale = 5
        scroll.showsVerticalScrollIndicator = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.frame = view.bounds
        scroll.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        shown.image = image
        shown.contentMode = .scaleAspectFit
        shown.frame = scroll.bounds
        shown.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        shown.accessibilityIdentifier = "picture-large"
        shown.isAccessibilityElement = true
        scroll.addSubview(shown)
        view.addSubview(scroll)
        scroll.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(close)))
        let done = UIButton(type: .system)
        done.setImage(UIImage(systemName: "xmark.circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 28, weight: .medium)), for: .normal)
        done.tintColor = UIColor.white.withAlphaComponent(0.85)
        done.accessibilityLabel = "Close"
        done.addTarget(self, action: #selector(close), for: .touchUpInside)
        done.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(done)
        NSLayoutConstraint.activate([
            done.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
            done.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -14),
            done.widthAnchor.constraint(equalToConstant: 44),
            done.heightAnchor.constraint(equalToConstant: 44),
        ])
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { shown }

    @objc private func close() { dismiss(animated: true) }
}
