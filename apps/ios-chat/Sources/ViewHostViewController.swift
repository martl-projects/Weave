import UIKit
import WeaveNode

/// A mini app (a chat's widget) or a lens (a board through its client service), filling the screen: its view in a
/// WeaveFrameView, fed with what the node's fold made of it, again whenever something of its place changes. Before a
/// widget's release was approved nothing of it runs: this says what it is and from whom, with a button to approve it.
final class ViewHostViewController: UIViewController {
    enum Source {
        /// A widget, by its message's id.
        case widget(message: String)
        /// A board of a place, shown through its lens.
        case board(space: String, board: String)
    }

    private let source: Source
    private let space: String
    private var frame: WeaveFrameView?
    /// The release whose view is in the frame, and the hosts it was loaded with: another one loads anew.
    private var shown: String?
    private var me: String?
    private var watching: NSObjectProtocol?
    private let tile = IconTile(symbol: "square.grid.2x2.fill")
    private let heading = UILabel()
    private let note = UILabel()
    private let approve = Theme.primaryButton("Approve and open")
    private let busy = UIActivityIndicatorView(style: .medium)
    private let card = UIStackView()

    init(_ source: Source, space: String, title: String) {
        self.source = source
        self.space = space
        super.init(nibName: nil, bundle: nil)
        self.title = title
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    deinit {
        if let watching { NotificationCenter.default.removeObserver(watching) }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.ground
        navigationItem.largeTitleDisplayMode = .never
        // What stands here while there is no view: what it is on a card, with what to do about it.
        heading.font = Theme.font(22, .bold, rounded: true, like: .title2)
        heading.textColor = Theme.ink
        heading.textAlignment = .center
        heading.numberOfLines = 0
        note.numberOfLines = 0
        note.textAlignment = .center
        note.font = Theme.font(15, .regular, like: .subheadline)
        note.textColor = Theme.soft
        approve.addTarget(self, action: #selector(approveIt), for: .touchUpInside)
        busy.color = Theme.soft
        tile.translatesAutoresizingMaskIntoConstraints = false
        tile.widthAnchor.constraint(equalToConstant: 64).isActive = true
        tile.heightAnchor.constraint(equalToConstant: 64).isActive = true
        let tileRow = UIStackView(arrangedSubviews: [tile])
        tileRow.axis = .vertical
        tileRow.alignment = .center
        for part in [tileRow, heading, note, busy, approve] { card.addArrangedSubview(part) }
        card.axis = .vertical
        card.spacing = 14
        card.setCustomSpacing(18, after: tileRow)
        card.setCustomSpacing(8, after: heading)
        card.setCustomSpacing(22, after: note)
        card.isLayoutMarginsRelativeArrangement = true
        card.layoutMargins = UIEdgeInsets(top: 28, left: 22, bottom: 22, right: 22)
        card.backgroundColor = Theme.surface
        card.layer.cornerRadius = 28
        card.layer.cornerCurve = .continuous
        card.layer.borderWidth = 1
        card.layer.borderColor = Theme.hairline.cgColor
        card.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(card)
        NSLayoutConstraint.activate([
            card.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -20),
            card.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            card.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
        ])
        say("Getting it ready…", waiting: true)
        // Something of this place came: what the view shows may have changed.
        watching = NotificationCenter.default.addObserver(forName: .weaveEvent, object: nil, queue: .main) { [weak self] event in
            guard let self, let scope = event.userInfo?["scope"] as? String, scope.hasSuffix(self.space) else { return }
            self.load()
        }
        load()
    }

    /// What the node says of it now, as the view's message and where its site is.
    private func load() {
        Task { @MainActor in
            do {
                let node = AppDelegate.node
                if self.me == nil { self.me = (try await node.call("whoami") as? [String: Any])?["did"] as? String }
                switch self.source {
                case .widget(let message):
                    guard let info = try await node.call("widgetView", [["message": message]]) as? [String: Any] else { return self.say("It isn't here.") }
                    self.take(widget: info)
                case .board(let space, let board):
                    guard let info = try await node.call("boardView", [["space": space, "board": board, "use": true]]) as? [String: Any] else { return self.say("It isn't here.") }
                    self.take(board: info)
                }
            } catch {
                self.say(error.localizedDescription)
            }
        }
    }

    private func take(widget info: [String: Any]) {
        if let problem = info["problem"] as? String { return say("This mini app can't run here: \(problem)") }
        guard info["approved"] as? Bool == true else {
            // Nothing of it runs before its member said so: what it is, from where, by whom, and what it may reach.
            let app = info["app"] as? [String: Any] ?? [:]
            let by = (info["by"] as? [String: Any])?["name"] as? String ?? "someone"
            var lines = ["\(app["name"] as? String ?? "A mini app") \(app["tag"] as? String ?? "")" + ((app["projectName"] as? String).map { " · from \($0)" } ?? ""), "Sent by \(by)"]
            if info["checked"] as? Bool != true { lines.append("Only its sender says where it comes from.") }
            if let net = info["net"] as? [String], !net.isEmpty { lines.append("It loads from \(net.joined(separator: ", "))") }
            lines.append("Nothing of it runs on this phone until you approve it.")
            say(lines.joined(separator: "\n"), asking: true)
            return
        }
        guard info["site"] as? Bool == true, let release = info["view"] as? String else { return say("This mini app has no view to show.") }
        let message: [String: Any] = ["weave": "view", "state": info["state"] ?? NSNull(), "actions": info["actions"] ?? [Any](), "widget": ["id": info["id"] ?? "", "title": info["title"] ?? ""], "me": ["did": me ?? ""], "can": WeaveFrameView.can]
        show(release: release, message: message)
    }

    private func take(board info: [String: Any]) {
        guard let lens = info["lens"] as? [String: Any], let release = lens["release"] as? String else { return say("This board has no lens.") }
        let name = lens["name"] as? String ?? "Its lens"
        if let problem = lens["problem"] as? String { return say("\(name) can't show this board: \(problem)") }
        guard lens["site"] as? Bool == true else { return say("\(name) has no view to show.") }
        let message: [String: Any] = ["weave": "view", "state": info["state"] ?? NSNull(), "actions": info["actions"] ?? [Any](), "board": info["board"] ?? NSNull(), "me": ["did": me ?? ""], "can": WeaveFrameView.can]
        show(release: release, message: message)
    }

    /// The view in its frame (made when its release is first known), with what it sees now.
    private func show(release: String, message: [String: Any]) {
        Task { @MainActor in
            do {
                if self.frame == nil || self.shown != release {
                    let base = try await AppDelegate.node.viewBase(release)
                    self.frame?.removeFromSuperview()
                    let frame = WeaveFrameView(node: AppDelegate.node, base: base)
                    frame.accessibilityIdentifier = "view"
                    frame.act = { [weak self] name, input in
                        guard let self else { return }
                        try await self.act(name, input)
                    }
                    frame.onClose = { [weak self] in self?.navigationController?.popViewController(animated: true) }
                    frame.translatesAutoresizingMaskIntoConstraints = false
                    self.view.addSubview(frame)
                    let safe = self.view.safeAreaLayoutGuide
                    NSLayoutConstraint.activate([frame.topAnchor.constraint(equalTo: safe.topAnchor), frame.bottomAnchor.constraint(equalTo: safe.bottomAnchor), frame.leadingAnchor.constraint(equalTo: self.view.leadingAnchor), frame.trailingAnchor.constraint(equalTo: self.view.trailingAnchor)])
                    self.frame = frame
                    self.shown = release
                }
                self.card.isHidden = true
                self.frame?.show(message)
            } catch {
                self.say(error.localizedDescription)
            }
        }
    }

    /// One of the view's actions, signed by the person with their rights.
    private func act(_ name: String, _ input: Any) async throws {
        switch source {
        case .widget(let message):
            try await AppDelegate.node.call("widgetAction", [["message": message, "action": name, "input": input]])
        case .board(let space, let board):
            try await AppDelegate.node.call("boardAction", [["space": space, "board": board, "action": name, "input": input]])
        }
        load()
    }

    @objc private func approveIt() {
        guard case .widget(let message) = source else { return }
        approve.isEnabled = false
        Task { @MainActor in
            defer { self.approve.isEnabled = true }
            do {
                try await AppDelegate.node.call("approveWidget", [["message": message]])
                self.say("Getting it ready…", waiting: true)
                self.load()
            } catch {
                self.say(error.localizedDescription, asking: true)
            }
        }
    }

    /// The card instead of a view: why there is none (yet), and the button where approving helps.
    private func say(_ text: String, asking: Bool = false, waiting: Bool = false) {
        frame?.removeFromSuperview()
        frame = nil
        shown = nil
        heading.text = title
        note.text = text
        card.isHidden = false
        approve.isHidden = !asking
        busy.isHidden = !waiting
        if waiting { busy.startAnimating() } else { busy.stopAnimating() }
    }
}

/// A place's boards that show through a lens: tap one to open it.
final class LensesViewController: UITableViewController {
    private let space: Space
    private var boards: [(name: String, title: String, lens: String)] = []
    private var problem: String?

    init(space: Space) {
        self.space = space
        super.init(style: .insetGrouped)
        title = "Lenses"
        navigationItem.largeTitleDisplayMode = .never
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "board")
        tableView.backgroundColor = Theme.ground
        Task { @MainActor in
            do {
                let all = try await AppDelegate.node.call("boards", [self.space.id]) as? [[String: Any]] ?? []
                self.boards = all.compactMap { board in
                    guard let name = board["name"] as? String, let lens = (board["lens"] as? [String: Any])?["name"] as? String else { return nil }
                    return (name, board["title"] as? String ?? name, lens)
                }
                if self.boards.isEmpty { self.problem = "No board of \(self.space.name) shows through a lens." }
            } catch {
                self.problem = error.localizedDescription
            }
            self.tableView.reloadData()
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { boards.count }
    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? { problem }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "board", for: indexPath)
        var content = cell.defaultContentConfiguration()
        content.text = boards[indexPath.row].title
        content.secondaryText = boards[indexPath.row].lens
        content.textProperties.font = Theme.font(17, .semibold, rounded: true, like: .headline)
        content.textProperties.color = Theme.ink
        content.secondaryTextProperties.color = Theme.soft
        content.image = UIImage(systemName: "square.stack.3d.up.fill")
        content.imageProperties.tintColor = Theme.mint
        cell.contentConfiguration = content
        cell.backgroundColor = Theme.surface
        cell.accessoryType = .disclosureIndicator
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let board = boards[indexPath.row]
        navigationController?.pushViewController(ViewHostViewController(.board(space: space.id, board: board.name), space: space.id, title: board.title), animated: true)
    }
}
