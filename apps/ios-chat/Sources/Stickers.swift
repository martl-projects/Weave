import PhotosUI
import UIKit
import WeaveNode

/// Stickers, the way a live chat has emotes: a code in a message's text (`:coffee:`) shows as a small picture in the
/// line, and a message that is nothing but one shows it large. Two kinds:
///
/// - a group's own (the node's `stickers`: pictures its members added under a name), as a channel has its emotes;
/// - everyone's own: Weave avatar's scenes, so `:coffee:` is whoever wrote it, themselves, with a cup.
///
/// A group's name wins over a scene of the same name. The text stays text: a Weave that knows no stickers shows the code.
enum Stickers {
    /// The scenes there are, by id. The renderer's own list (its ids stay for good), so a line is laid out at once,
    /// before the renderer is loaded; the picker asks the renderer itself.
    static let scenes: Set<String> = ["idea", "celebrate", "shipped", "bug", "question", "thinking", "hello", "coffee", "thanks", "fixing", "coding", "late-night", "bookworm", "cozy", "good-dog", "bird-friend", "gaming", "level-up"]

    /// How large a sticker is in a line, and alone.
    static let inline: CGFloat = 34
    static let alone: CGFloat = 120

    enum Part: Equatable {
        case text(String)
        case sticker(String)
    }

    private static let code = try! NSRegularExpression(pattern: ":([a-z][a-z0-9-]{1,20}):")

    /// A text as what is written and the stickers between: the codes that name a scene or one of the group's own.
    static func parts(_ text: String, group: [String: String]) -> [Part] {
        var parts: [Part] = []
        var from = text.startIndex
        let whole = NSRange(text.startIndex..., in: text)
        for match in code.matches(in: text, range: whole) {
            guard let all = Range(match.range, in: text), let range = Range(match.range(at: 1), in: text) else { continue }
            let name = String(text[range])
            guard group[name] != nil || scenes.contains(name) else { continue }
            if from < all.lowerBound { parts.append(.text(String(text[from..<all.lowerBound]))) }
            parts.append(.sticker(name))
            from = all.upperBound
        }
        if from < text.endIndex { parts.append(.text(String(text[from...]))) }
        return parts
    }

    /// The one sticker a text is, if it is nothing else.
    static func alone(_ text: String, group: [String: String]) -> String? {
        let parts = parts(text.trimmingCharacters(in: .whitespacesAndNewlines), group: group)
        if parts.count == 1, case .sticker(let name) = parts[0] { return name }
        return nil
    }

    /// A group's own stickers, as the node has them: their pictures by name.
    static func ofGroup(_ space: String) async -> [GroupSticker] {
        let found = (try? await AppDelegate.node.call("stickers", [space]) as? [[String: Any]]) ?? []
        return found.compactMap { sticker in
            guard let name = sticker["name"] as? String, let image = sticker["image"] as? String else { return nil }
            return GroupSticker(name: name, image: image, by: (sticker["by"] as? [String: Any])?["did"] as? String ?? "")
        }
    }

    /// A picture as a sticker's: at most 256 points a side, as a PNG (its clear parts stay clear).
    static func prepared(_ image: UIImage) -> Data? {
        let longest = max(image.size.width, image.size.height)
        let scale = min(1, 256 / max(longest, 1))
        let size = CGSize(width: max(1, image.size.width * scale), height: max(1, image.size.height * scale))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).pngData { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    }
}

/// One of a group's own stickers.
struct GroupSticker {
    let name: String
    /// Its picture (a wblob: reference).
    let image: String
    /// Who added it.
    let by: String
}

/// The stickers to choose from: the group's own first (with a tile to add one from a photo), then the person's own,
/// themselves in every scene. A tap gives the sticker's name to whoever asked.
final class StickerPickerViewController: UIViewController, UICollectionViewDataSource, UICollectionViewDelegate, PHPickerViewControllerDelegate {
    private let me: String
    private let space: Space
    private let pick: (String) -> Void
    /// The group's stickers changed (one was added or removed): whoever shows them reads them again.
    var onChanged: (() -> Void)?
    private var group: [GroupSticker] = []
    private var scenes: [AvatarRenderer.Scene] = []
    private var grid: UICollectionView!

    init(me: String, space: Space, pick: @escaping (String) -> Void) {
        self.me = me
        self.space = space
        self.pick = pick
        super.init(nibName: nil, bundle: nil)
        if let sheet = sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.prefersGrabberVisible = true
            sheet.preferredCornerRadius = 28
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.surface

        // Four across, as wide as the sheet allows, each part under its heading.
        let side = NSCollectionLayoutDimension.fractionalWidth(0.25)
        let item = NSCollectionLayoutItem(layoutSize: NSCollectionLayoutSize(widthDimension: side, heightDimension: .fractionalHeight(1)))
        let row = NSCollectionLayoutGroup.horizontal(layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .fractionalWidth(0.3)), subitems: [item])
        let section = NSCollectionLayoutSection(group: row)
        section.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 12, bottom: 14, trailing: 12)
        section.boundarySupplementaryItems = [NSCollectionLayoutBoundarySupplementaryItem(layoutSize: NSCollectionLayoutSize(widthDimension: .fractionalWidth(1), heightDimension: .absolute(44)), elementKind: UICollectionView.elementKindSectionHeader, alignment: .top)]
        grid = UICollectionView(frame: .zero, collectionViewLayout: UICollectionViewCompositionalLayout(section: section))
        grid.backgroundColor = .clear
        grid.dataSource = self
        grid.delegate = self
        grid.register(StickerCell.self, forCellWithReuseIdentifier: "sticker")
        grid.register(StickerHeading.self, forSupplementaryViewOfKind: UICollectionView.elementKindSectionHeader, withReuseIdentifier: "heading")
        grid.contentInset.top = 18
        grid.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(grid)
        NSLayoutConstraint.activate([
            grid.topAnchor.constraint(equalTo: view.topAnchor),
            grid.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            grid.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            grid.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        load()
    }

    private func load() {
        Task { @MainActor in
            self.group = await Stickers.ofGroup(self.space.id)
            self.grid.reloadData()
            // Those a line can show: the renderer's scenes that are stickers here.
            if self.scenes.isEmpty {
                self.scenes = await AppDelegate.avatars.scenes().filter { Stickers.scenes.contains($0.id) }
                self.grid.reloadData()
            }
        }
    }

    // The group's own (and the tile that adds one), then the person's.
    func numberOfSections(in collectionView: UICollectionView) -> Int { 2 }
    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int { section == 0 ? group.count + 1 : scenes.count }

    func collectionView(_ collectionView: UICollectionView, viewForSupplementaryElementOfKind kind: String, at indexPath: IndexPath) -> UICollectionReusableView {
        let heading = collectionView.dequeueReusableSupplementaryView(ofKind: kind, withReuseIdentifier: "heading", for: indexPath) as! StickerHeading
        heading.show(indexPath.section == 0 ? space.name : "You")
        return heading
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        let cell = collectionView.dequeueReusableCell(withReuseIdentifier: "sticker", for: indexPath) as! StickerCell
        if indexPath.section == 1 { cell.show(scenes[indexPath.item], of: me) } else if indexPath.item < group.count { cell.show(group[indexPath.item]) } else { cell.showAdd() }
        return cell
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        if indexPath.section == 0, indexPath.item == group.count { return add() }
        pick(indexPath.section == 0 ? group[indexPath.item].name : scenes[indexPath.item].id)
        dismiss(animated: true)
    }

    /// Held down, one of the group's own: taken back (the node says who may).
    func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemAt indexPath: IndexPath, point: CGPoint) -> UIContextMenuConfiguration? {
        guard indexPath.section == 0, indexPath.item < group.count else { return nil }
        let sticker = group[indexPath.item]
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            UIMenu(children: [UIAction(title: "Remove :\(sticker.name):", image: UIImage(systemName: "trash"), attributes: .destructive) { _ in
                Task { @MainActor in
                    do {
                        try await AppDelegate.node.call("removeSticker", [["space": self?.space.id ?? "", "name": sticker.name]])
                        self?.onChanged?()
                        self?.load()
                    } catch {
                        self?.tell(error.localizedDescription)
                    }
                }
            }])
        }
    }

    // MARK: - A new one, from a photo

    private func add() {
        var choice = PHPickerConfiguration()
        choice.filter = .images
        choice.selectionLimit = 1
        let photos = PHPickerViewController(configuration: choice)
        photos.delegate = self
        present(photos, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        // The photos go first: a question put up while they still leave is never shown.
        picker.dismiss(animated: true) { [weak self] in
            guard let chosen = results.first?.itemProvider, chosen.canLoadObject(ofClass: UIImage.self) else { return }
            chosen.loadObject(ofClass: UIImage.self) { object, _ in
                guard let image = object as? UIImage else { return }
                DispatchQueue.main.async { self?.name(image) }
            }
        }
    }

    /// What the new sticker is called: what is written between colons to show it.
    private func name(_ image: UIImage) {
        let ask = UIAlertController(title: "Name the sticker", message: "Writing :name: in \(space.name) shows it. Small letters, digits and dashes.", preferredStyle: .alert)
        ask.addTextField { field in
            field.placeholder = "name"
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        ask.addAction(UIAlertAction(title: "Add", style: .default) { [weak self] _ in
            guard let self, let data = Stickers.prepared(image) else { return }
            let name = (ask.textFields?.first?.text ?? "").trimmingCharacters(in: .whitespaces).lowercased()
            Task { @MainActor in
                do {
                    let ref = try await AppDelegate.node.call("putBlob", [["data": data.base64EncodedString(), "type": "image/png"]])
                    try await AppDelegate.node.call("addSticker", [["space": self.space.id, "name": name, "image": ref]])
                    self.onChanged?()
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
}

/// Above a part of the stickers: whose they are.
final class StickerHeading: UICollectionReusableView {
    private let label = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        label.font = Theme.font(20, .bold, rounded: true, like: .title3)
        label.textColor = Theme.ink
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10), label.centerYAnchor.constraint(equalTo: centerYAnchor)])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(_ text: String) { label.text = text }
}

/// One sticker to choose: its picture, and what it says under it.
final class StickerCell: UICollectionViewCell {
    private let picture = UIImageView()
    private let label = UILabel()
    private var showing = ""

    override init(frame: CGRect) {
        super.init(frame: frame)
        picture.contentMode = .scaleAspectFit
        label.font = Theme.font(11, .medium, like: .caption2)
        label.textColor = Theme.soft
        label.textAlignment = .center
        label.adjustsFontSizeToFitWidth = true
        label.minimumScaleFactor = 0.8
        let stack = UIStackView(arrangedSubviews: [picture, label])
        stack.axis = .vertical
        stack.spacing = 2
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 4),
            stack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -4),
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 4),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -4),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .button
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    private func start(_ key: String, says text: String) {
        showing = key
        label.text = text
        accessibilityLabel = text
        picture.tintColor = nil
        picture.contentMode = .scaleAspectFit
        picture.image = nil
    }

    /// The person themselves in a scene.
    func show(_ scene: AvatarRenderer.Scene, of did: String) {
        start("scene:" + scene.id, says: scene.label)
        picture.image = AppDelegate.avatars.stickerIfDrawn(of: did, scene: scene.id)
        guard picture.image == nil else { return }
        Task { @MainActor in
            let image = await AppDelegate.avatars.sticker(of: did, scene: scene.id)
            if self.showing == "scene:" + scene.id { self.picture.image = image }
        }
    }

    /// One of the group's own.
    func show(_ sticker: GroupSticker) {
        start("group:" + sticker.image, says: ":\(sticker.name):")
        picture.image = Pictures.peek(sticker.image)
        guard picture.image == nil else { return }
        Task { @MainActor in
            let image = await Pictures.get(sticker.image)
            if self.showing == "group:" + sticker.image { self.picture.image = image }
        }
    }

    /// The tile that adds one.
    func showAdd() {
        start("add", says: "Add sticker")
        picture.image = UIImage(systemName: "plus.circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 34, weight: .regular))
        picture.tintColor = Theme.coral
        picture.contentMode = .center
    }
}
