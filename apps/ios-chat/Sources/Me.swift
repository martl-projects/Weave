import UIKit
import WeaveNode

/*
 * The person's own: who they are to the others (their name and their avatar), the keys that sign for them (this phone,
 * their other devices, their agents), and where their chats are kept while this phone is away (their account at a
 * storage node, and how much of its room is used). What the desktop has in "Keys & devices" and the profile, as far as
 * a phone's node does it.
 */
final class MeViewController: UITableViewController {
    /// A key that signs for the person, as the node lists it (`keys`).
    private struct Key: Decodable {
        let did: String
        let role: String
        let name: String?
        let current: Bool
        let revokedAfter: Int?
        let events: Int
        let lastTime: String?
        let forked: Bool
    }

    private struct Identity: Decodable {
        let recoverable: Bool
        let forks: [String]
    }

    private struct Held: Decodable {
        let storage: String
        let connected: Bool
        let why: String?
    }

    private enum Row {
        case name
        case roll
        case keep
        case back
        case key(Key)
        case held
        case room
        case accounts
        case leave
    }

    private var did = ""
    private var name = ""
    private var keys: [Key] = []
    private var identity: Identity?
    private var held: Held?
    private var room: (used: Int, quota: Int)?
    /// A look that was rolled and isn't kept yet.
    private var rolled: [String: Any]?
    private var rolling = false
    private let face = AvatarView()
    private let tried = UIImageView()
    private let called = UILabel()
    /// What the list's own screen does for these two.
    private let onAccounts: () -> Void
    private let onLeave: () -> Void

    init(accounts: @escaping () -> Void, leave: @escaping () -> Void) {
        onAccounts = accounts
        onLeave = leave
        super.init(style: .insetGrouped)
        title = "You"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    private var sections: [(title: String?, foot: String?, rows: [Row])] {
        var you: [Row] = [.name]
        you += rolled == nil ? [.roll] : [.keep, .roll, .back]
        var keysFoot = identity.map { $0.recoverable ? "Your 24 words bring your account back, and take a lost device's key away." : "This account has no recovery words." }
        if let forks = identity?.forks, !forks.isEmpty { keysFoot = "A key of yours signed in two places at once. If that wasn't you, take it away." }
        let kept: [Row] = held == nil ? [.held] : room == nil ? [.held] : [.held, .room]
        let keptFoot = held == nil
            ? "Nobody keeps your chats for you: the others get what you write while this app is open."
            : "It keeps what you write for the others while this phone is away, sealed: it can read none of it. A video stays there for two days."
        return [
            (nil, nil, you),
            ("Devices and agents", keysFoot, keys.map { .key($0) }),
            ("Where your chats are kept", keptFoot, kept),
            (nil, nil, [.accounts, .leave]),
        ]
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        tableView.backgroundColor = Theme.ground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        // The person as the others see them, above everything.
        called.font = Theme.font(26, .heavy, rounded: true, like: .title1)
        called.textColor = Theme.ink
        called.textAlignment = .center
        called.accessibilityIdentifier = "me-name"
        tried.contentMode = .scaleAspectFill
        tried.clipsToBounds = true
        tried.layer.cornerRadius = 52
        tried.isHidden = true
        tried.accessibilityIdentifier = "me-rolled"
        let head = UIView(frame: CGRect(x: 0, y: 0, width: view.bounds.width, height: 176))
        for part in [face, tried, called] as [UIView] {
            part.translatesAutoresizingMaskIntoConstraints = false
            head.addSubview(part)
        }
        NSLayoutConstraint.activate([
            face.topAnchor.constraint(equalTo: head.topAnchor, constant: 14),
            face.centerXAnchor.constraint(equalTo: head.centerXAnchor),
            face.widthAnchor.constraint(equalToConstant: 104),
            face.heightAnchor.constraint(equalToConstant: 104),
            tried.topAnchor.constraint(equalTo: face.topAnchor),
            tried.bottomAnchor.constraint(equalTo: face.bottomAnchor),
            tried.leadingAnchor.constraint(equalTo: face.leadingAnchor),
            tried.trailingAnchor.constraint(equalTo: face.trailingAnchor),
            called.topAnchor.constraint(equalTo: face.bottomAnchor, constant: 12),
            called.leadingAnchor.constraint(equalTo: head.leadingAnchor, constant: 20),
            called.trailingAnchor.constraint(equalTo: head.trailingAnchor, constant: -20),
        ])
        tableView.tableHeaderView = head
        load()
    }

    private func load() {
        Task { @MainActor in
            let node = AppDelegate.node
            if let me = try? await node.call("whoami") as? [String: Any] {
                self.did = me["did"] as? String ?? ""
                self.name = me["name"] as? String ?? ""
            }
            self.keys = ((try? await node.call("keys")) as [Key]?) ?? []
            self.identity = try? await node.call("identityInfo")
            self.held = try? await node.call("heldAt")
            if let room = try? await node.call("fileRoom", [0]) as? [String: Any], let used = room["used"] as? Int, let quota = room["quota"] as? Int { self.room = (used, quota) }
            self.show()
        }
    }

    private func show() {
        called.text = name
        if !did.isEmpty { face.show(person: did, name: name) }
        tried.isHidden = tried.image == nil || rolled == nil
        tableView.reloadData()
    }

    private func tell(_ error: Error) {
        let say = UIAlertController(title: nil, message: error.localizedDescription, preferredStyle: .alert)
        say.addAction(UIAlertAction(title: "OK", style: .default))
        present(say, animated: true)
    }

    // MARK: - The list

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].rows.count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { sections[section].title }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? { sections[section].foot }

    private static func size(_ bytes: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(max(0, bytes)), countStyle: .file) }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        var look = UIListContentConfiguration.valueCell()
        look.textProperties.font = Theme.font(16, .medium)
        look.textProperties.color = Theme.ink
        look.secondaryTextProperties.font = Theme.font(14, .regular, like: .subheadline)
        look.secondaryTextProperties.color = Theme.soft
        cell.accessoryType = .none
        cell.accessoryView = nil
        cell.selectionStyle = .default
        cell.backgroundColor = Theme.surface
        cell.accessibilityIdentifier = nil
        switch sections[indexPath.section].rows[indexPath.row] {
        case .name:
            look.text = "Name"
            look.secondaryText = name
            cell.accessoryType = .disclosureIndicator
            cell.accessibilityIdentifier = "me-rename"
        case .roll:
            look.text = rolled == nil ? "Roll a new look" : "Roll again"
            look.image = UIImage(systemName: "dice")
            look.imageProperties.tintColor = Theme.ink
            look.secondaryText = rolling ? "…" : nil
            cell.accessibilityIdentifier = "me-roll"
        case .keep:
            look.text = "Keep this look"
            look.image = UIImage(systemName: "checkmark.circle.fill")
            look.imageProperties.tintColor = Theme.coral
            look.textProperties.color = Theme.coral
            cell.accessibilityIdentifier = "me-keep"
        case .back:
            look.text = "Back to my look"
            look.image = UIImage(systemName: "arrow.uturn.backward")
            look.imageProperties.tintColor = Theme.soft
        case .key(let key):
            look = UIListContentConfiguration.subtitleCell()
            look.textProperties.font = Theme.font(16, .medium)
            look.textProperties.color = key.revokedAfter == nil ? Theme.ink : Theme.faint
            look.secondaryTextProperties.font = Theme.font(13, .regular, like: .footnote)
            look.secondaryTextProperties.color = key.forked ? Theme.coral : Theme.soft
            // This phone's own key is named for how it came here (a link's "browser:iphone"): said as what it is.
            look.text = key.current ? "This phone" : key.name ?? String(key.did.suffix(10))
            var said = [key.current ? (key.name ?? "Its own key") : key.role == "agent" ? "Agent" : "Device"]
            if key.revokedAfter != nil { said.append("taken away") } else if let last = Times.date(key.lastTime) { said.append("last signed \(Times.brief(last))") }
            if key.forked { said.append("signed in two places at once") }
            look.secondaryText = said.joined(separator: " · ")
            look.image = UIImage(systemName: key.current ? "iphone" : key.role == "agent" ? "sparkles" : "laptopcomputer")
            look.imageProperties.tintColor = key.revokedAfter == nil ? Theme.ink : Theme.faint
            cell.selectionStyle = .none
        case .held:
            look.text = held.flatMap { URL(string: $0.storage)?.host } ?? "Nowhere yet"
            look.secondaryText = held.map { $0.connected ? "Connected" : "Not connected" }
            look.image = UIImage(systemName: held == nil ? "icloud.slash" : "externaldrive.connected.to.line.below")
            look.imageProperties.tintColor = Theme.ink
            cell.selectionStyle = held?.connected == false && held?.why != nil ? .default : .none
            cell.accessibilityIdentifier = "me-held"
        case .room:
            look.text = "Room used"
            look.secondaryText = room.map { "\(Self.size($0.used)) of \(Self.size($0.quota))" }
            let bar = UIProgressView(progressViewStyle: .default)
            bar.frame = CGRect(x: 0, y: 0, width: 64, height: 4)
            bar.progressTintColor = Theme.coral
            bar.trackTintColor = Theme.raised
            bar.progress = room.map { Float($0.used) / Float(max(1, $0.quota)) } ?? 0
            cell.accessoryView = bar
            cell.selectionStyle = .none
            cell.accessibilityIdentifier = "me-room"
        case .accounts:
            look.text = "My accounts elsewhere"
            look.image = UIImage(systemName: "checkmark.seal")
            look.imageProperties.tintColor = Theme.ink
            cell.accessoryType = .disclosureIndicator
        case .leave:
            look.text = "Leave this phone"
            look.textProperties.color = Theme.coral
            look.image = UIImage(systemName: "rectangle.portrait.and.arrow.right")
            look.imageProperties.tintColor = Theme.coral
        }
        cell.contentConfiguration = look
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch sections[indexPath.section].rows[indexPath.row] {
        case .name: rename()
        case .roll: roll()
        case .keep: keep()
        case .back:
            rolled = nil
            tried.image = nil
            show()
        case .held:
            if let held, !held.connected, let why = held.why {
                let say = UIAlertController(title: "Not connected", message: why, preferredStyle: .alert)
                say.addAction(UIAlertAction(title: "OK", style: .default))
                present(say, animated: true)
            }
        case .accounts: onAccounts()
        case .leave: onLeave()
        case .key, .room: break
        }
    }

    // MARK: - Name and look

    private func rename() {
        let ask = UIAlertController(title: "Your name", message: "As the others see you, everywhere.", preferredStyle: .alert)
        ask.addTextField { field in
            field.text = self.name
            field.autocapitalizationType = .words
            field.accessibilityIdentifier = "me-name-field"
        }
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        ask.addAction(UIAlertAction(title: "Save", style: .default) { [weak self] _ in
            guard let self else { return }
            let name = (ask.textFields?.first?.text ?? "").trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty, name != self.name else { return }
            Task { @MainActor in
                do {
                    _ = try await AppDelegate.node.call("setProfile", [["name": name]])
                    self.name = name
                    self.show()
                } catch {
                    self.tell(error)
                }
            }
        })
        present(ask, animated: true)
    }

    /// A new look to try: shown in place of the person's own, kept only when they say so.
    private func roll() {
        guard !rolling else { return }
        rolling = true
        tableView.reloadData()
        Task { @MainActor in
            defer {
                self.rolling = false
                self.show()
            }
            guard let figure = await AppDelegate.avatars.roll(), let image = await AppDelegate.avatars.face(figure: figure) else {
                let say = UIAlertController(title: nil, message: "A new look can't be drawn on this device right now.", preferredStyle: .alert)
                say.addAction(UIAlertAction(title: "OK", style: .default))
                self.present(say, animated: true)
                return
            }
            self.rolled = figure
            self.tried.image = image
        }
    }

    private func keep() {
        guard let figure = rolled else { return }
        Task { @MainActor in
            do {
                _ = try await AppDelegate.node.call("setProfile", [["avatar": figure]])
                AppDelegate.avatars.forget(self.did)
                self.rolled = nil
                self.tried.image = nil
                self.show()
            } catch {
                self.tell(error)
            }
        }
    }

    // MARK: - Taking a key away

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard case .key(let key) = sections[indexPath.section].rows[indexPath.row], !key.current, key.revokedAfter == nil else { return nil }
        let take = UIContextualAction(style: .destructive, title: "Take away") { [weak self] _, _, done in
            self?.takeAway(key)
            done(true)
        }
        return UISwipeActionsConfiguration(actions: [take])
    }

    /// An agent's key goes with a word; a device's needs the 24 words, which only the person has.
    private func takeAway(_ key: Key) {
        let named = key.name ?? String(key.did.suffix(10))
        let device = key.role != "agent"
        let ask = UIAlertController(title: "Take \(named) away?", message: device ? "What it signs from now on counts for nothing. Your 24 words are needed for it." : "What this agent signs from now on counts for nothing.", preferredStyle: .alert)
        if device {
            ask.addTextField { field in
                field.placeholder = "Your 24 words"
                field.autocapitalizationType = .none
                field.autocorrectionType = .no
            }
        }
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        ask.addAction(UIAlertAction(title: "Take away", style: .destructive) { [weak self] _ in
            var input: [String: Any] = ["key": key.did]
            if device { input["words"] = (ask.textFields?.first?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
            Task { @MainActor in
                do {
                    _ = try await AppDelegate.node.call("revokeKey", [input])
                    self?.load()
                } catch {
                    self?.tell(error)
                }
            }
        })
        present(ask, animated: true)
    }
}
