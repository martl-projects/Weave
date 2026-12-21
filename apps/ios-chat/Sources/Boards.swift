import UIKit
import WeaveNode

/// A board of a place, as the node lists it (`boards`).
struct Board {
    let name: String
    let title: String
    /// posts, issues or proposals.
    let type: String
    let count: Int
    /// Its lens's name, if it shows through one.
    let lens: String?

    init?(_ said: [String: Any]) {
        guard let name = said["name"] as? String else { return nil }
        self.name = name
        title = said["title"] as? String ?? name
        type = said["type"] as? String ?? "posts"
        count = said["count"] as? Int ?? 0
        lens = (said["lens"] as? [String: Any])?["name"] as? String
    }

    /// A board with a lens shows through it; any other shows its posts.
    @MainActor
    func screen(in space: Space) -> UIViewController {
        lens == nil ? BoardViewController(space: space, board: self) : ViewHostViewController(.board(space: space.id, board: name), space: space.id, title: title)
    }

    var symbol: String {
        if lens != nil { return "square.stack.3d.up.fill" }
        switch type {
        case "issues": return "checklist"
        case "proposals": return "hand.raised.fill"
        default: return "text.bubble.fill"
        }
    }
}

/// A post, as the node gives it (`posts`, `post`).
struct Post: Decodable {
    struct Issue: Decodable {
        let status: String
    }

    let id: String
    let type: String
    let by: Message.Actor
    let title: String
    let text: String
    let link: String?
    /// An attached image (a wblob: reference).
    let image: String?
    /// Its author's avatar in a scene, by the scene's id; "none" for no picture.
    let scene: String?
    let time: String
    let score: Int
    /// The person's own vote: 1, -1 or 0.
    let myVote: Int
    /// Messages in its chat.
    let chat: Int
    let pinned: Bool
    let issue: Issue?

    /// The scenes a post without a picture of its own gets, picked by its id: the same one every time, for everyone
    /// (the desktop's pickedScene, apps/desktop/src/renderer/avatar.tsx).
    private static let picked = ["hello", "thinking", "coffee", "coding", "bookworm", "cozy", "bird-friend", "good-dog", "idea", "celebrate"]

    /// What its picture is: its image, a scene with its author in it, or nothing.
    enum Picture {
        case image(String)
        case scene(String)
        case none
    }

    var picture: Picture {
        if let image, !image.isEmpty { return .image(image) }
        if scene == "none" { return .none }
        if let scene, !scene.isEmpty { return .scene(scene) }
        var hash: UInt32 = 2_166_136_261
        for unit in id.utf16 { hash = (hash ^ UInt32(unit)) &* 16_777_619 }
        return .scene(Post.picked[Int(hash % UInt32(Post.picked.count))])
    }
}

/// A post's picture. A post with an image shows it large; one without shows its author in its scene, small beside
/// the title (on a soft ground of the author's colours): what the post brought itself gets the room.
final class PostPictureView: UIView {
    /// Which of the two this view is for; it stays away for the other.
    enum Shows {
        case image
        case scene
    }

    private let shows: Shows
    private let ground = CAGradientLayer()
    private let picture = UIImageView()
    private var showing = ""

    init(_ shows: Shows) {
        self.shows = shows
        super.init(frame: .zero)
        ground.startPoint = CGPoint(x: 0, y: 0)
        ground.endPoint = CGPoint(x: 1, y: 1)
        layer.addSublayer(ground)
        layer.cornerRadius = shows == .image ? 16 : 10
        layer.cornerCurve = .continuous
        clipsToBounds = true
        addSubview(picture)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func layoutSubviews() {
        super.layoutSubviews()
        ground.frame = bounds
        picture.frame = bounds
    }

    /// False when the post has no picture of this view's kind (then whoever lays it out leaves it away).
    @discardableResult
    func show(_ post: Post) -> Bool {
        showing = post.id
        picture.image = nil
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        ground.colors = Theme.fill(post.by.did).map { UIColor(cgColor: $0).withAlphaComponent(0.55).cgColor }
        CATransaction.commit()
        switch (post.picture, shows) {
        case (.image(let ref), .image):
            picture.contentMode = .scaleAspectFill
            picture.image = Pictures.peek(ref)
            if picture.image == nil {
                Task { @MainActor in
                    let image = await Pictures.get(ref)
                    if self.showing == post.id { self.picture.image = image }
                }
            }
        case (.scene(let scene), .scene):
            // Close up: at this size all of the figure would be too small to read.
            picture.contentMode = .scaleAspectFit
            picture.image = AppDelegate.avatars.stickerIfDrawn(of: post.by.did, agent: post.by.agent, scene: scene)
            if picture.image == nil {
                Task { @MainActor in
                    let image = await AppDelegate.avatars.sticker(of: post.by.did, agent: post.by.agent, scene: scene)
                    if self.showing == post.id { self.picture.image = image }
                }
            }
        default:
            return false
        }
        return true
    }
}

/// A place's boards: where what should stay is kept, beside the chat that runs by. A board holds posts (each with a
/// chat of its own), or shows through a lens. A group's owner makes its boards.
final class BoardsViewController: UITableViewController {
    private let space: Space
    private var boards: [Board] = []
    /// The project's websites that are open now, under its boards.
    private var sites: [Website] = []
    private var watching: NSObjectProtocol?
    /// Opened for itself (a project from the list), not from the place's chat: its chat is offered here.
    private let chat: Bool

    init(space: Space, chat: Bool = false) {
        self.space = space
        self.chat = chat
        super.init(style: .plain)
        title = chat ? space.name : "Boards"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    deinit {
        if let watching { NotificationCenter.default.removeObserver(watching) }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        tableView.backgroundColor = Theme.ground
        tableView.separatorStyle = .none
        tableView.rowHeight = 76
        tableView.register(BoardCell.self, forCellReuseIdentifier: "board")
        let add = UIBarButtonItem(image: UIImage(systemName: "plus"), style: .plain, target: self, action: #selector(newBoard))
        add.accessibilityLabel = "New board"
        add.tintColor = Theme.ink
        navigationItem.rightBarButtonItem = add
        if chat {
            let talk = UIBarButtonItem(image: UIImage(systemName: "bubble.left.and.bubble.right"), style: .plain, target: self, action: #selector(openChat))
            talk.accessibilityLabel = "Chat"
            talk.tintColor = Theme.ink
            navigationItem.rightBarButtonItems = [add, talk]
            LinkMaker.offer(on: self, to: LinkAim(space: space.id, title: space.name))
        }
        watching = NotificationCenter.default.addObserver(forName: .weaveEvent, object: nil, queue: .main) { [weak self] event in
            guard let self, let scope = event.userInfo?["scope"] as? String, scope.hasSuffix(self.space.id) else { return }
            self.load()
        }
        load()
    }

    private func load() {
        Task { @MainActor in
            do {
                let found = try await AppDelegate.node.call("boards", [self.space.id]) as? [[String: Any]] ?? []
                self.boards = found.compactMap(Board.init)
                // A project's websites: those that are open, the person's own served elsewhere among them.
                if self.space.kind == "project", let all: [Website] = try? await AppDelegate.node.call("websites", [self.space.id]) { self.sites = all.filter { $0.open && !$0.mine } }
                self.tableView.reloadData()
                self.tableView.backgroundView = self.boards.isEmpty && self.sites.isEmpty ? Self.empty(self.space.name) : nil
            } catch {
                self.tell(error.localizedDescription)
            }
        }
    }

    @objc private func openChat() {
        navigationController?.pushViewController(ChatViewController(space: space, title: space.name, direct: false), animated: true)
    }

    private static func empty(_ name: String) -> UIView {
        let title = UILabel()
        title.text = "No boards yet"
        title.font = Theme.font(22, .bold, rounded: true, like: .title2)
        title.textColor = Theme.ink
        title.textAlignment = .center
        let more = UILabel()
        more.text = "The chat runs by; a board keeps what should stay: plans, lists, photos. \(name)'s owner adds one with +."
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

    /// A new board, by its title (the node makes its name of it, and says who may).
    @objc private func newBoard() {
        let ask = UIAlertController(title: "New board", message: "What is it for? Its posts stay; each has a chat of its own.", preferredStyle: .alert)
        ask.addTextField { field in
            field.placeholder = "Title"
            field.autocapitalizationType = .sentences
        }
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        ask.addAction(UIAlertAction(title: "Add", style: .default) { [weak self] _ in
            guard let self else { return }
            let title = (ask.textFields?.first?.text ?? "").trimmingCharacters(in: .whitespaces)
            guard !title.isEmpty else { return }
            Task { @MainActor in
                do {
                    try await AppDelegate.node.call("setBoard", [["project": self.space.id, "name": title, "title": title]])
                    self.load()
                } catch {
                    self.tell(error.localizedDescription)
                }
            }
        })
        present(ask, animated: true)
    }

    private func tell(_ problem: String) {
        let say = UIAlertController(title: nil, message: problem, preferredStyle: .alert)
        say.addAction(UIAlertAction(title: "OK", style: .default))
        present(say, animated: true)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { section == 0 ? boards.count : sites.count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { section == 1 && !sites.isEmpty ? "Websites" : nil }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "board", for: indexPath) as! BoardCell
        if indexPath.section == 0 { cell.show(boards[indexPath.row]) } else { cell.show(sites[indexPath.row]) }
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        if indexPath.section == 1 {
            let site = sites[indexPath.row]
            guard site.mayJoin else { return tell("This website is for the people it was opened for: a show's ticket holders, or a tier's members.") }
            navigationController?.pushViewController(WebsiteViewController(space: space, site: site), animated: true)
            return
        }
        let board = boards[indexPath.row]
        navigationController?.pushViewController(board.screen(in: space), animated: true)
    }
}

/// A board's line: its sign, its title, and what is in it.
final class BoardCell: UITableViewCell {
    private var tile = IconTile(symbol: "text.bubble.fill")
    private let title = UILabel()
    private let about = UILabel()
    private let row = UIStackView()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        selectionStyle = .none
        title.font = Theme.font(17, .semibold, rounded: true, like: .headline)
        title.textColor = Theme.ink
        about.font = Theme.font(14, .regular, like: .subheadline)
        about.textColor = Theme.soft
        let texts = UIStackView(arrangedSubviews: [title, about])
        texts.axis = .vertical
        texts.spacing = 3
        let arrow = UIImageView(image: UIImage(systemName: "chevron.right", withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)))
        arrow.tintColor = Theme.faint
        arrow.setContentHuggingPriority(.required, for: .horizontal)
        row.addArrangedSubview(tile)
        row.addArrangedSubview(texts)
        row.addArrangedSubview(arrow)
        row.spacing = 14
        row.alignment = .center
        row.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 20),
            row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),
            row.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
        ])
        size(tile)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    private func size(_ tile: IconTile) {
        tile.translatesAutoresizingMaskIntoConstraints = false
        tile.widthAnchor.constraint(equalToConstant: 50).isActive = true
        tile.heightAnchor.constraint(equalToConstant: 50).isActive = true
    }

    func show(_ board: Board) {
        // Its sign by what it is: a lens in mint and yellow, posts in coral and yellow.
        let next = IconTile(symbol: board.symbol, colours: board.lens == nil ? [Theme.coral, Theme.yellow] : [Theme.mint, Theme.yellow])
        row.insertArrangedSubview(next, at: 0)
        tile.removeFromSuperview()
        tile = next
        size(next)
        title.text = board.title
        let one = board.type == "issues" ? "issue" : board.type == "proposals" ? "proposal" : "post"
        let holds = board.count == 1 ? "1 \(one)" : "\(board.count) \(one)s"
        about.text = board.lens.map { "\($0) · \(holds)" } ?? holds
    }

    /// A website of the project, in the same line: its name, who serves it and who is there.
    func show(_ site: Website) {
        let next = IconTile(symbol: "globe", colours: [Theme.mint, Theme.coral])
        row.insertArrangedSubview(next, at: 0)
        tile.removeFromSuperview()
        tile = next
        size(next)
        title.text = site.name
        about.text = site.about
    }
}

/// One board: its posts as cards, the pinned first, as the node orders them. A tap opens a post with its chat; + writes one.
final class BoardViewController: UITableViewController {
    private let space: Space
    private let board: Board
    private var posts: [Post] = []
    /// How each proposal stands, by its post: said in its line.
    private var standing: [String: String] = [:]
    private var watching: NSObjectProtocol?

    init(space: Space, board: Board) {
        self.space = space
        self.board = board
        super.init(style: .plain)
        title = board.title
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    deinit {
        if let watching { NotificationCenter.default.removeObserver(watching) }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        tableView.backgroundColor = Theme.ground
        tableView.separatorStyle = .none
        tableView.register(PostCell.self, forCellReuseIdentifier: "post")
        let write = UIBarButtonItem(image: UIImage(systemName: "square.and.pencil"), style: .plain, target: self, action: #selector(compose))
        write.accessibilityLabel = board.type == "issues" ? "New issue" : board.type == "proposals" ? "New proposal" : "New post"
        write.tintColor = Theme.ink
        navigationItem.rightBarButtonItem = write
        LinkMaker.offer(on: self, to: LinkAim(space: space.id, board: board.name, title: board.title))
        watching = NotificationCenter.default.addObserver(forName: .weaveEvent, object: nil, queue: .main) { [weak self] event in
            guard let self, let scope = event.userInfo?["scope"] as? String, scope.hasSuffix(self.space.id) else { return }
            self.load()
        }
        load()
    }

    private func load() {
        Task { @MainActor in
            do {
                self.posts = try await AppDelegate.node.call("posts", [["space": self.space.id, "board": self.board.name]])
                if self.board.type == "proposals", let all: [ProposalFacts] = try? await AppDelegate.node.call("proposals", [self.space.id]) {
                    self.standing = Dictionary(all.map { ($0.id, $0.brief) }) { first, _ in first }
                }
                self.tableView.reloadData()
                self.tableView.backgroundView = self.posts.isEmpty ? Self.empty() : nil
            } catch {
                self.navigationItem.prompt = error.localizedDescription
            }
        }
    }

    private static func empty() -> UIView {
        let label = UILabel()
        label.text = "Nothing posted here yet."
        label.font = Theme.font(16, .regular, like: .callout)
        label.textColor = Theme.faint
        label.textAlignment = .center
        return label
    }

    @objc private func compose() {
        let writing = ComposeViewController(space: space, board: board) { [weak self] in self?.load() }
        present(UINavigationController(rootViewController: writing), animated: true)
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { posts.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "post", for: indexPath) as! PostCell
        cell.show(posts[indexPath.row], standing: standing[posts[indexPath.row].id])
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let post = posts[indexPath.row]
        navigationController?.pushViewController(ChatViewController(space: space, title: board.title, direct: true, post: post), animated: true)
    }
}

/// What stands under a post: who wrote it and when, how it is voted, how much is said about it.
func postFacts(_ post: Post, body: UIFont, standing: String? = nil) -> NSAttributedString {
    let facts = NSMutableAttributedString()
    let add = { (text: String, font: UIFont, ink: UIColor) in facts.append(NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: ink])) }
    let bold = Theme.font(body.pointSize, .semibold, rounded: true, like: .footnote)
    if post.pinned { add("Pinned · ", bold, Theme.coral) }
    add(post.by.name ?? String(post.by.did.suffix(8)), bold, Theme.name(post.by.did))
    if let agent = post.by.agent { add(" ✦ \(agent)", body, Theme.soft) }
    if let time = Times.date(post.time) { add(" · \(Times.brief(time))", body, Theme.faint) }
    if let status = post.issue?.status { add(" · \(IssueFacts.word(status))", bold, IssueFacts.colour(status)) }
    if let standing { add(" · \(standing)", bold, Theme.soft) }
    add("   ▲ \(post.score)", bold, post.myVote > 0 ? Theme.coral : Theme.soft)
    add("   \(post.chat) \(post.chat == 1 ? "reply" : "replies")", body, Theme.soft)
    return facts
}

/// A post as a line of the board, with a hairline under it and nothing around it (the room is the posts'): its image
/// large on top (if it has one), else its author's scene small beside its title, how it begins, and its facts.
final class PostCell: UITableViewCell {
    private let edge = UIView()
    private let image = PostPictureView(.image)
    private let picture = PostPictureView(.scene)
    private let title = UILabel()
    private let text = UILabel()
    private let facts = UILabel()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        selectionStyle = .none
        edge.backgroundColor = Theme.hairline
        edge.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(edge)
        title.font = Theme.font(17, .semibold, rounded: true, like: .headline)
        title.textColor = Theme.ink
        title.numberOfLines = 2
        text.font = Theme.font(15, .regular, like: .subheadline)
        text.textColor = Theme.soft
        text.numberOfLines = 2
        facts.numberOfLines = 1
        let texts = UIStackView(arrangedSubviews: [title, text, facts])
        texts.axis = .vertical
        texts.spacing = 3
        texts.setCustomSpacing(6, after: text)
        let beside = UIStackView(arrangedSubviews: [picture, texts])
        beside.spacing = 10
        beside.alignment = .top
        let row = UIStackView(arrangedSubviews: [image, beside])
        row.axis = .vertical
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(row)
        // Just under required: a hidden picture has no height in its stack.
        let tall = image.heightAnchor.constraint(equalToConstant: 180)
        tall.priority = UILayoutPriority(999)
        let wide = picture.widthAnchor.constraint(equalToConstant: 32)
        wide.priority = UILayoutPriority(999)
        NSLayoutConstraint.activate([
            tall,
            wide,
            row.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 11),
            row.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -12),
            row.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 18),
            row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -18),
            edge.heightAnchor.constraint(equalToConstant: 1),
            edge.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            edge.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            edge.trailingAnchor.constraint(equalTo: row.trailingAnchor),
            picture.heightAnchor.constraint(equalTo: picture.widthAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(_ post: Post, standing: String? = nil) {
        image.isHidden = !image.show(post)
        picture.isHidden = !picture.show(post)
        title.text = post.title
        text.text = LinkText.plain(post.text).replacingOccurrences(of: "\n", with: " ")
        text.isHidden = post.text.isEmpty
        facts.attributedText = postFacts(post, body: Theme.font(13, .regular, like: .footnote), standing: standing)
    }
}

/// A post above its chat: its picture, its title, all of its text, its link, and the person's vote.
final class PostHeaderView: UIView {
    /// The person voted: 1 for it, 0 to take that back.
    var onVote: ((Int) -> Void)?
    /// A link was tapped: the post's own, or one in its text.
    var onLink: ((String) -> Void)? { didSet { text.onLink = onLink } }
    private let image = PostPictureView(.image)
    private let picture = PostPictureView(.scene)
    private let title = UILabel()
    private let facts = UILabel()
    private let text = LinkLabel()
    private let link = UIButton(type: .system)
    private let vote = UIButton(type: .system)
    /// What an issue or a proposal is beyond its post, and what to do about it.
    let work = WorkPanel()
    private var post: Post?

    override init(frame: CGRect) {
        super.init(frame: frame)
        title.font = Theme.font(24, .bold, rounded: true, like: .title2)
        title.textColor = Theme.ink
        title.numberOfLines = 0
        facts.numberOfLines = 0
        text.numberOfLines = 0
        link.contentHorizontalAlignment = .leading
        link.titleLabel?.font = Theme.font(15, .medium, like: .subheadline)
        link.titleLabel?.lineBreakMode = .byTruncatingMiddle
        link.addTarget(self, action: #selector(open), for: .touchUpInside)
        vote.addTarget(self, action: #selector(voted), for: .touchUpInside)
        vote.accessibilityIdentifier = "vote"
        let voteRow = UIStackView(arrangedSubviews: [vote, UIView()])
        let edge = UIView()
        edge.backgroundColor = Theme.hairline
        edge.heightAnchor.constraint(equalToConstant: 1).isActive = true
        let named = UIStackView(arrangedSubviews: [title, facts])
        named.axis = .vertical
        named.spacing = 6
        let head = UIStackView(arrangedSubviews: [picture, named])
        head.spacing = 12
        head.alignment = .top
        let stack = UIStackView(arrangedSubviews: [image, head, text, link, work, voteRow, edge])
        stack.axis = .vertical
        stack.spacing = 10
        stack.setCustomSpacing(16, after: image)
        stack.setCustomSpacing(14, after: head)
        stack.setCustomSpacing(16, after: voteRow)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        // Just under required: a hidden picture has no height in its stack.
        let tall = image.heightAnchor.constraint(equalToConstant: 220)
        tall.priority = UILayoutPriority(999)
        let wide = picture.widthAnchor.constraint(equalToConstant: 40)
        wide.priority = UILayoutPriority(999)
        NSLayoutConstraint.activate([tall, wide, picture.heightAnchor.constraint(equalTo: picture.widthAnchor)])
        let bottom = stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8)
        // The table sets this view's height from what is in it: until then the two may disagree.
        bottom.priority = .defaultHigh
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: topAnchor, constant: 10),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 18),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
            bottom,
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(_ post: Post) {
        self.post = post
        image.isHidden = !image.show(post)
        picture.isHidden = !picture.show(post)
        title.text = post.title
        facts.attributedText = postFacts(post, body: Theme.font(14, .regular, like: .footnote))
        text.attributedText = Links.marked(post.text, font: Theme.font(16, .regular), ink: Theme.ink)
        text.isHidden = post.text.isEmpty
        link.setTitle(post.link, for: .normal)
        link.isHidden = (post.link ?? "").isEmpty
        var look = post.myVote > 0 ? UIButton.Configuration.filled() : UIButton.Configuration.tinted()
        look.baseBackgroundColor = Theme.coral
        look.baseForegroundColor = post.myVote > 0 ? Theme.onColour : Theme.coral
        look.cornerStyle = .capsule
        look.image = UIImage(systemName: "arrowtriangle.up.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .bold))
        look.imagePadding = 7
        look.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: 14, bottom: 8, trailing: 16)
        look.attributedTitle = AttributedString(post.myVote > 0 ? "Upvoted · \(post.score)" : "Upvote · \(post.score)", attributes: AttributeContainer([.font: Theme.font(15, .bold, rounded: true, like: .subheadline)]))
        vote.configuration = look
    }

    @objc private func voted() {
        guard let post else { return }
        onVote?(post.myVote > 0 ? 0 : 1)
    }

    @objc private func open() {
        if let link = post?.link { onLink?(link) }
    }
}

/// A new post for a board: its title, and what it says.
final class ComposeViewController: UIViewController, UITextViewDelegate, UITextFieldDelegate {
    private let space: Space
    private let board: Board
    private let done: () -> Void
    private let heading = UITextField()
    private let text = UITextView()
    private let hint = UILabel()
    /// How long a proposal is open for votes.
    private let open = UISegmentedControl(items: ["1 day", "3 days", "1 week"])
    private static let hours = [24, 72, 168]

    init(space: Space, board: Board, done: @escaping () -> Void) {
        self.space = space
        self.board = board
        self.done = done
        super.init(nibName: nil, bundle: nil)
        title = board.title
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.ground
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(cancel))
        let post = UIBarButtonItem(title: board.type == "issues" ? "Open" : board.type == "proposals" ? "Propose" : "Post", style: .done, target: self, action: #selector(send))
        post.accessibilityIdentifier = "post"
        navigationItem.rightBarButtonItem = post
        // A proposal is open for a while: how long is its maker's to say.
        open.selectedSegmentIndex = 1
        open.accessibilityIdentifier = "proposal-open"
        open.isHidden = board.type != "proposals"
        open.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(open)
        heading.placeholder = "Title"
        heading.font = Theme.font(24, .bold, rounded: true, like: .title2)
        heading.textColor = Theme.ink
        heading.accessibilityIdentifier = "title"
        heading.returnKeyType = .next
        heading.delegate = self
        text.font = Theme.font(17, .regular)
        text.textColor = Theme.ink
        text.backgroundColor = .clear
        text.textContainerInset = .zero
        text.textContainer.lineFragmentPadding = 0
        text.delegate = self
        text.accessibilityIdentifier = "text"
        hint.text = board.type == "issues" ? "What is to do?" : board.type == "proposals" ? "What should be decided, and why?" : "What is it about?"
        hint.font = text.font
        hint.textColor = Theme.faint
        hint.translatesAutoresizingMaskIntoConstraints = false
        text.addSubview(hint)
        for view in [heading, text] {
            view.translatesAutoresizingMaskIntoConstraints = false
            self.view.addSubview(view)
        }
        NSLayoutConstraint.activate([
            heading.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 18),
            heading.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 22),
            heading.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -22),
            text.topAnchor.constraint(equalTo: heading.bottomAnchor, constant: 14),
            text.leadingAnchor.constraint(equalTo: heading.leadingAnchor),
            text.trailingAnchor.constraint(equalTo: heading.trailingAnchor),
            text.bottomAnchor.constraint(equalTo: open.isHidden ? view.keyboardLayoutGuide.topAnchor : open.topAnchor, constant: -12),
            open.leadingAnchor.constraint(equalTo: heading.leadingAnchor),
            open.trailingAnchor.constraint(equalTo: heading.trailingAnchor),
            open.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -12),
            hint.topAnchor.constraint(equalTo: text.topAnchor),
            hint.leadingAnchor.constraint(equalTo: text.leadingAnchor),
        ])
        heading.becomeFirstResponder()
    }

    func textViewDidChange(_ textView: UITextView) { hint.isHidden = !textView.text.isEmpty }

    /// From the title on to the text.
    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        text.becomeFirstResponder()
        return false
    }

    @objc private func cancel() { dismiss(animated: true) }

    @objc private func send() {
        let title = (heading.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        navigationItem.rightBarButtonItem?.isEnabled = false
        Task { @MainActor in
            do {
                let said = self.text.text.trimmingCharacters(in: .whitespacesAndNewlines)
                // An issue and a proposal are made as what they are (they are posts of their board all the same).
                switch self.board.type {
                case "issues":
                    try await AppDelegate.node.call("openIssue", [["project": self.space.id, "board": self.board.name, "title": title, "text": said]])
                case "proposals":
                    try await AppDelegate.node.call("propose", [["project": self.space.id, "board": self.board.name, "title": title, "text": said, "hours": Self.hours[max(0, self.open.selectedSegmentIndex)]]])
                default:
                    try await AppDelegate.node.call("submit", [["space": self.space.id, "board": self.board.name, "title": title, "text": said]])
                }
                self.done()
                self.dismiss(animated: true)
            } catch {
                self.navigationItem.rightBarButtonItem?.isEnabled = true
                self.navigationItem.prompt = error.localizedDescription
            }
        }
    }
}
