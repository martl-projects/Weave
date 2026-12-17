import SafariServices
import UIKit
import WeaveNode

/// Where the links people write lead (LinkText finds them). What is Weave's opens in this app: a post with its chat, a
/// place, the chat with a person, an invitation's question. A web page opens in the app that is made for it if there is
/// one, else over the chat, so the person is back with one tap.
@MainActor
enum Links {
    nonisolated static let key = NSAttributedString.Key("weave.link")

    /// A text with its links marked, for a LinkLabel.
    static func marked(_ text: String, font: UIFont, ink: UIColor) -> NSAttributedString {
        let said = NSMutableAttributedString()
        for part in LinkText.parts(text) {
            var look: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: ink]
            if let link = part.link {
                look[.foregroundColor] = Theme.link
                look[.underlineStyle] = NSUnderlineStyle.single.rawValue
                look[key] = link
            }
            said.append(NSAttributedString(string: part.text, attributes: look))
        }
        return said
    }

    /// The first link of a text: what a held line offers to copy.
    static func first(_ text: String) -> String? { LinkText.parts(text).lazy.compactMap(\.link).first }

    static func open(_ link: String, from screen: UIViewController) {
        guard let target = LinkText.target(of: link) else { return }
        Task { @MainActor in
            do {
                switch target {
                case .web(let url): web(url, from: screen)
                case .post(let ref): try await post(ref, from: screen)
                case .place(let id): try await place(id, from: screen)
                case .person(let address): try await person(address, from: screen)
                case .invite(let link): try await invite(link, from: screen)
                case .welcome(let link): try await welcome(link, from: screen)
                }
            } catch {
                Log.say("chat [links] \(error.localizedDescription)")
                tell(error.localizedDescription, on: screen)
            }
        }
    }

    // MARK: - Each kind

    private static func web(_ url: URL, from screen: UIViewController) {
        guard ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return UIApplication.shared.open(url) }
        // An app of its own for this address (a video's, a map's); without one, the page over the chat.
        UIApplication.shared.open(url, options: [.universalLinksOnly: true]) { taken in
            guard !taken, screen.viewIfLoaded?.window != nil, screen.presentedViewController == nil else { return }
            let page = SFSafariViewController(url: url)
            page.preferredControlTintColor = Theme.coral
            screen.present(page, animated: true)
        }
    }

    private static func post(_ ref: String, from screen: UIViewController) async throws {
        guard let found: PlacedPost = try? await AppDelegate.node.call("post", [ref]) else {
            return tell("This post isn't on this phone. It may be in a project or group you're not in, or it hasn't reached you yet.", on: screen)
        }
        guard let place = found.space else { return tell("“\(found.post.title)” is a public post. Weave Chat shows the posts of groups and projects.", on: screen) }
        // The address of a project itself gives the project's own post.
        if found.post.type == "project" { return try await self.place(place.id, from: screen) }
        screen.navigationController?.pushViewController(ChatViewController(space: place, title: found.post.title, direct: true, post: found.post), animated: true)
    }

    private static func place(_ id: String, from screen: UIViewController) async throws {
        let spaces: [Space] = try await AppDelegate.node.call("spaces")
        guard let space = spaces.first(where: { $0.id == id }) else { return tell("You're not in this place. Someone in it can invite you.", on: screen) }
        show(space, from: screen)
    }

    private static func show(_ space: Space, from screen: UIViewController) {
        let next: UIViewController = space.kind == "project" ? BoardsViewController(space: space, chat: true) : ChatViewController(space: space, title: space.name, direct: false)
        screen.navigationController?.pushViewController(next, animated: true)
    }

    /// The chat with them. It is there for friends; about anyone else the node says what is missing.
    private static func person(_ address: String, from screen: UIViewController) async throws {
        guard let who = try? await AppDelegate.node.call("profile", [address]) as? [String: Any], let did = who["did"] as? String else {
            return tell("Nobody with this address is known on this phone yet.", on: screen)
        }
        if who["me"] as? Bool == true { return tell("That is you.", on: screen) }
        let space: Space = try await AppDelegate.node.call("openChat", [did])
        screen.navigationController?.pushViewController(ChatViewController(space: space, title: who["name"] as? String ?? String(did.suffix(8)), direct: true), animated: true)
    }

    /// An invitation joins nothing by a tap: what it says first, then the person's yes.
    private static func invite(_ link: String, from screen: UIViewController) async throws {
        let look: Invite = try await AppDelegate.node.call("lookAtInvite", [link])
        if look.standing == "member" { return try await place(look.space.id, from: screen) }
        guard look.standing == "open" else { return tell(look.about, on: screen) }
        let asks = look.kind == "knock"
        let who = look.inviter.name
        let about = asks ? "\(who ?? "Whoever invites you") decides once you have asked." : "Its members will see that you joined."
        ask(who.map { "\($0) invites you to \(look.space.name)" } ?? "You're invited to \(look.space.name)", who == nil ? "Who made this invitation isn't known on this phone. " + about : about, yes: asks ? "Ask to join" : "Join", on: screen) {
            let space: Space = try await AppDelegate.node.call("joinSpace", [link])
            NotificationCenter.default.post(name: LinkCard.stale, object: link)
            if asks { tell("You have asked. \(look.space.name) appears here once they said yes.", on: screen) } else { show(space, from: screen) }
        }
    }

    /// The same for an invitation that is a page: it may lead into several places.
    private static func welcome(_ link: String, from screen: UIViewController) async throws {
        let look: Welcome = try await AppDelegate.node.call("lookAtOnboardLink", [link])
        // The person's own, or one to where they are already: straight there.
        if look.mine || (!look.spaces.isEmpty && look.spaces.allSatisfy(\.member)) { return try await follow(link, look, from: screen) }
        let by = look.by.name ?? "Someone"
        let new = look.spaces.filter { !$0.member }.map(\.name).joined(separator: ", ")
        let what = new.isEmpty ? "You and \(by) become friends." : "You’ll be in \(new), and friends with \(by)."
        ask(look.spaces.isEmpty ? "\(by) wants to connect with you. Become friends?" : "\(by) invites you to “\(look.title)”", [look.welcome.map { "“\($0)”" }, what].compactMap { $0 }.joined(separator: "\n\n"), yes: look.spaces.isEmpty ? "Become friends" : "Join", on: screen) {
            try await follow(link, look, from: screen)
        }
    }

    /// Follow it, and go where it leads: the place first, then the board or the post in it, which may still be on
    /// its way when the person has only just joined.
    private static func follow(_ link: String, _ look: Welcome, from screen: UIViewController) async throws {
        let followed: Followed = try await AppDelegate.node.call("followOnboardLink", [link])
        guard let space = followed.open ?? followed.joined.first else {
            if !look.mine { tell("You and \(look.by.name ?? "they") are friends as soon as their Weave has heard of it.", on: screen) }
            return
        }
        if space.waiting == true { return tell("You have asked to join \(space.name). It opens here once you're let in.", on: screen) }
        show(space, from: screen)
        guard let target = followed.target, target.post != nil || target.board != nil, let navigation = screen.navigationController, let arrived = navigation.topViewController else { return }
        for _ in 0..<60 {
            // Gone on by themselves: nothing more opens over them.
            guard navigation.topViewController === arrived, arrived.presentedViewController == nil else { return }
            if let id = target.post {
                if let found: PlacedPost = try? await AppDelegate.node.call("post", [id]) {
                    return navigation.pushViewController(ChatViewController(space: space, title: found.post.title, direct: true, post: found.post), animated: true)
                }
            } else if let name = target.board, let all = try? await AppDelegate.node.call("boards", [space.id]) as? [[String: Any]], let board = all.compactMap(Board.init).first(where: { $0.name == name }) {
                return navigation.pushViewController(board.screen(in: space), animated: true)
            }
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
    }

    // MARK: - Said and asked

    private static func tell(_ text: String, on screen: UIViewController) {
        let say = UIAlertController(title: nil, message: text, preferredStyle: .alert)
        say.addAction(UIAlertAction(title: "OK", style: .default))
        screen.present(say, animated: true)
    }

    private static func ask(_ title: String, _ text: String, yes: String, on screen: UIViewController, then go: @escaping @MainActor () async throws -> Void) {
        let ask = UIAlertController(title: title, message: text, preferredStyle: .alert)
        ask.addAction(UIAlertAction(title: "Not now", style: .cancel))
        let agree = UIAlertAction(title: yes, style: .default) { _ in
            Task { @MainActor in
                do { try await go() } catch { tell(error.localizedDescription, on: screen) }
            }
        }
        ask.addAction(agree)
        ask.preferredAction = agree
        screen.present(ask, animated: true)
    }
}

/// A post with where it is, as the node's `post` gives it.
struct PlacedPost: Decodable {
    let post: Post
    let space: Space?
    let board: String?

    private enum Keys: String, CodingKey { case space, board }

    init(from decoder: Decoder) throws {
        post = try Post(from: decoder)
        let fields = try decoder.container(keyedBy: Keys.self)
        space = try fields.decodeIfPresent(Space.self, forKey: .space)
        board = try fields.decodeIfPresent(String.self, forKey: .board)
    }
}

/// What an invitation says, and where the person stands with its place (`lookAtInvite`).
struct Invite: Decodable {
    struct Person: Decodable {
        let did: String
        let name: String?
    }

    let kind: String
    let space: Space
    let inviter: Person
    let standing: String
    let problem: String?

    /// One line on where the person stands with it.
    var about: String {
        switch standing {
        case "open": return "\(inviter.name.map { "\($0) invites you" } ?? "You're invited") · \(kind == "knock" ? "Ask to join" : "Join")"
        case "member": return "You're in · Open"
        case "waiting": return "You asked to join"
        case "mine": return "Your invitation"
        case "expired": return "This invitation has expired"
        default: return problem ?? "This invitation doesn't work"
        }
    }
}

/// What an invitation's page says (`lookAtOnboardLink`), and what following it gave.
private struct Welcome: Decodable {
    struct Place: Decodable {
        let id: String
        let name: String
        let member: Bool
    }

    let by: Invite.Person
    let title: String
    let spaces: [Place]
    let welcome: String?
    let mine: Bool
}

private struct Followed: Decodable {
    struct Target: Decodable {
        let board: String?
        let post: String?
    }

    let open: Space?
    let target: Target?
    let joined: [Space]
}

/// A text whose links can be tapped (Links.marked). Taps beside them go to whatever is under it, as with any label;
/// so does holding it down.
final class LinkLabel: UILabel {
    var onLink: ((String) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = true
        // A label with actions of its own is no text to iOS unless it says so.
        isAccessibilityElement = true
        accessibilityTraits = .staticText
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped(_:))))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    /// For those who hear the screen: each link is an action of the line.
    override var accessibilityCustomActions: [UIAccessibilityCustomAction]? {
        get {
            guard let text = attributedText else { return nil }
            var actions: [UIAccessibilityCustomAction] = []
            text.enumerateAttribute(Links.key, in: NSRange(location: 0, length: text.length)) { link, range, _ in
                guard let link = link as? String else { return }
                actions.append(UIAccessibilityCustomAction(name: "Open \((text.string as NSString).substring(with: range))") { [weak self] _ in
                    self?.onLink?(link)
                    return true
                })
            }
            return actions.isEmpty ? nil : actions
        }
        set {}
    }

    override func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
        gesture is UITapGestureRecognizer ? link(at: gesture.location(in: self)) != nil : super.gestureRecognizerShouldBegin(gesture)
    }

    @objc private func tapped(_ tap: UITapGestureRecognizer) {
        if let link = link(at: tap.location(in: self)) { onLink?(link) }
    }

    /// The link under a finger, which is larger than a line of text: the text is laid out again as the label did it.
    private func link(at point: CGPoint) -> String? {
        guard let text = attributedText, text.length > 0 else { return nil }
        let storage = NSTextStorage(attributedString: text)
        let layout = NSLayoutManager()
        let box = NSTextContainer(size: CGSize(width: bounds.width, height: .greatestFiniteMagnitude))
        box.lineFragmentPadding = 0
        layout.addTextContainer(box)
        storage.addLayoutManager(layout)
        var nearest: String?
        var least: CGFloat = 8
        storage.enumerateAttribute(Links.key, in: NSRange(location: 0, length: storage.length)) { link, range, _ in
            guard let link = link as? String else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            layout.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: box) { rect, _ in
                let away = hypot(max(rect.minX - point.x, 0, point.x - rect.maxX), max(rect.minY - point.y, 0, point.y - rect.maxY))
                if away <= least {
                    nearest = link
                    least = away
                }
            }
        }
        return nearest
    }
}

/// What a Weave link in a message leads to, as a small card under the line: a post's title and where it is, a place, an
/// invitation and who sent it. Its height is the same before and after the node has said it, so the stream keeps still.
/// Web pages get none: to show a page's title, every reader's phone would have to ask that page for it.
final class LinkCard: UIControl {
    /// What a card says changed (the person joined): its link is the note's object.
    static let stale = Notification.Name("weave.link.stale")

    private struct Look {
        let symbol: String
        let title: String
        let about: String
    }

    /// What was said of a link before, for a line that comes into sight again.
    private static var kept: [String: Look] = [:]

    private let symbol = UIImageView()
    private let title = UILabel()
    private let about = UILabel()
    private var link: String?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.surface
        layer.cornerRadius = 16
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = Theme.hairline.cgColor
        symbol.tintColor = Theme.link
        symbol.contentMode = .center
        title.font = Theme.font(15, .semibold, rounded: true, like: .subheadline)
        title.textColor = Theme.ink
        about.font = Theme.font(13, .regular, like: .footnote)
        about.textColor = Theme.soft
        let texts = UIStackView(arrangedSubviews: [title, about])
        texts.axis = .vertical
        texts.spacing = 2
        let row = UIStackView(arrangedSubviews: [symbol, texts])
        row.spacing = 10
        row.alignment = .center
        row.isUserInteractionEnabled = false
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        // Just under required: a hidden card has no height in its stack.
        let bottom = row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -10)
        bottom.priority = UILayoutPriority(999)
        NSLayoutConstraint.activate([
            symbol.widthAnchor.constraint(equalToConstant: 26),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 10),
            bottom,
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .button
        NotificationCenter.default.addObserver(self, selector: #selector(changed(_:)), name: Self.stale, object: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override var isHighlighted: Bool { didSet { alpha = isHighlighted ? 0.6 : 1 } }

    override func traitCollectionDidChange(_ before: UITraitCollection?) {
        super.traitCollectionDidChange(before)
        layer.borderColor = Theme.hairline.cgColor
    }

    /// The first link of a text that gets a card: one of Weave's own.
    static func link(in text: String) -> String? {
        LinkText.parts(text).first {
            switch $0.target {
            case .post, .place, .invite, .welcome: return true
            default: return false
            }
        }?.link
    }

    func show(_ link: String?) {
        self.link = link
        isHidden = link == nil
        guard let link else { return }
        put(Self.kept[link] ?? Look(symbol: "link", title: "…", about: " "))
        // Asked again each time: a post's title, or where one stands with an invitation, may have changed.
        Task { @MainActor in
            let look = await Self.look(at: link)
            Self.kept[link] = look
            if self.link == link { self.put(look) }
        }
    }

    @objc private func changed(_ note: Notification) {
        if let link, note.object as? String == link { show(link) }
    }

    private func put(_ look: Look) {
        symbol.image = UIImage(systemName: look.symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold))
        title.text = look.title
        about.text = look.about
        accessibilityLabel = "\(look.title), \(look.about)"
    }

    @MainActor
    private static func look(at link: String) async -> Look {
        let node = AppDelegate.node
        switch LinkText.target(of: link) {
        case .post(let ref):
            guard let found: PlacedPost = try? await node.call("post", [ref]) else { break }
            if found.post.type == "project" { return Look(symbol: "square.stack.3d.up.fill", title: found.post.title, about: "Project") }
            // The board by its title, as the place's boards call it.
            var board = found.board
            if let name = board, let space = found.space, let all = try? await node.call("boards", [space.id]) as? [[String: Any]] {
                board = all.compactMap(Board.init).first { $0.name == name }?.title ?? name
            }
            let place = [found.space?.name ?? "Public post", board].compactMap { $0 }.joined(separator: " · ")
            return Look(symbol: "text.bubble.fill", title: found.post.title, about: place)
        case .place(let id):
            let spaces: [Space] = (try? await node.call("spaces")) ?? []
            guard let space = spaces.first(where: { $0.id == id }) else { break }
            return Look(symbol: space.kind == "project" ? "square.stack.3d.up.fill" : "person.2.fill", title: space.name, about: space.kind.prefix(1).uppercased() + space.kind.dropFirst())
        case .invite(let link):
            guard let invite: Invite = try? await node.call("lookAtInvite", [link]) else { return Look(symbol: "envelope.fill", title: "Invitation", about: "It can't be read") }
            return Look(symbol: "envelope.open.fill", title: invite.space.name, about: invite.about)
        case .welcome(let link):
            // Nothing is asked for it before it is tapped: its storage node would learn who reads along.
            return Look(symbol: "envelope.open.fill", title: "Invitation", about: "\(URL(string: link)?.host ?? "Weave") · Open")
        default:
            break
        }
        return Look(symbol: "questionmark.circle", title: "Not on this phone", about: "You may not be in its place")
    }
}
