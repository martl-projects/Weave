import UIKit

/// How Weave Chat looks: the logo's three colours (coral, yellow, mint) on its black, in the dark; on warm paper in
/// the light. Rounded type for what names things, the system's for what is read. One place, so every screen agrees.
enum Theme {
    // The logo's colours (art/logo1.png).
    static let coral = UIColor(hex: 0xFF5454)
    static let yellow = UIColor(hex: 0xF5E271)
    static let mint = UIColor(hex: 0x5BE1A8)
    /// What is written on one of the logo's colours: its black.
    static let onColour = UIColor(hex: 0x121014)

    static let ground = UIColor(light: 0xF6F3EE, dark: 0x0B0B0E)
    static let surface = UIColor(light: 0xFFFFFF, dark: 0x16161B)
    static let raised = UIColor(light: 0xECE8E1, dark: 0x23232B)
    static let ink = UIColor(light: 0x15141A, dark: 0xF3F1EC)
    static let soft = UIColor(light: 0x6A6872, dark: 0x9C9AA8)
    /// A link in a text: the logo's coral, deep enough to read on paper.
    static let link = UIColor(light: 0xC7362F, dark: 0xFF8A80)
    static let faint = UIColor(light: 0xA5A2AC, dark: 0x5D5B69)
    static let hairline = UIColor { $0.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.09) : UIColor.black.withAlphaComponent(0.08) }

    /// The colours people's names are written in: bright on the dark, deep enough to read on paper.
    private static let names: [UIColor] = [
        UIColor(light: 0xE0393E, dark: 0xFF6B6B), UIColor(light: 0x0B9467, dark: 0x5BE1A8), UIColor(light: 0xA9780A, dark: 0xF5E271),
        UIColor(light: 0x2F6FE4, dark: 0x7FB3FF), UIColor(light: 0x7C4DE8, dark: 0xB9A0FF), UIColor(light: 0xD0267A, dark: 0xFF85BE),
        UIColor(light: 0x0A88A8, dark: 0x62D6EE), UIColor(light: 0xD9560B, dark: 0xFFA568),
    ]
    /// What their signs are filled with: always the bright ones, with the logo's black on them.
    private static let fills: [(UInt32, UInt32)] = [
        (0xFF6B6B, 0xFF9A7A), (0x5BE1A8, 0x8FF0C8), (0xF5E271, 0xFAD46B), (0x7FB3FF, 0xA5C8FF),
        (0xB9A0FF, 0xD3B8FF), (0xFF85BE, 0xFFA8A8), (0x62D6EE, 0x7FE8D0), (0xFFA568, 0xFFC56B),
    ]

    private static func index(_ key: String) -> Int {
        Int(key.unicodeScalars.reduce(UInt32(7)) { ($0 &* 31) &+ $1.value } % UInt32(names.count))
    }

    /// The colour of someone's name (their id decides: it stays when the name changes).
    static func name(_ key: String) -> UIColor { names[index(key)] }
    /// The two colours of their sign.
    static func fill(_ key: String) -> [CGColor] {
        let pair = fills[index(key)]
        return [UIColor(hex: pair.0).cgColor, UIColor(hex: pair.1).cgColor]
    }

    /// A font that grows with the reader's text size. Rounded for names, titles and buttons.
    static func font(_ size: CGFloat, _ weight: UIFont.Weight = .regular, rounded: Bool = false, like style: UIFont.TextStyle = .body) -> UIFont {
        var font = UIFont.systemFont(ofSize: size, weight: weight)
        if rounded, let descriptor = font.fontDescriptor.withDesign(.rounded) { font = UIFont(descriptor: descriptor, size: size) }
        return UIFontMetrics(forTextStyle: style).scaledFont(for: font)
    }

    /// The bars at the top: the ground's colour, rounded titles, the logo's coral for what can be tapped.
    static func apply(to window: UIWindow) {
        window.tintColor = coral
        window.backgroundColor = ground
        let bar = UINavigationBarAppearance()
        bar.configureWithTransparentBackground()
        bar.backgroundColor = ground
        bar.titleTextAttributes = [.font: font(17, .semibold, rounded: true, like: .headline), .foregroundColor: ink]
        bar.largeTitleTextAttributes = [.font: font(34, .heavy, rounded: true, like: .largeTitle), .foregroundColor: ink]
        UINavigationBar.appearance().standardAppearance = bar
        UINavigationBar.appearance().scrollEdgeAppearance = bar
        UINavigationBar.appearance().compactAppearance = bar
    }

    /// The button a screen is about: coral, the logo's black on it.
    static func primaryButton(_ title: String, symbol: String? = nil) -> UIButton {
        var look = UIButton.Configuration.filled()
        look.baseBackgroundColor = coral
        look.baseForegroundColor = onColour
        look.background.cornerRadius = 18
        look.cornerStyle = .fixed
        look.contentInsets = NSDirectionalEdgeInsets(top: 17, leading: 22, bottom: 17, trailing: 22)
        look.imagePadding = 10
        if let symbol { look.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .bold)) }
        look.attributedTitle = AttributedString(title, attributes: AttributeContainer([.font: font(17, .bold, rounded: true, like: .headline)]))
        return UIButton(configuration: look)
    }

    /// A second way, said quietly.
    static func quietButton(_ title: String) -> UIButton {
        var look = UIButton.Configuration.plain()
        look.baseForegroundColor = ink
        look.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16)
        look.attributedTitle = AttributedString(title, attributes: AttributeContainer([.font: font(15, .semibold, rounded: true, like: .subheadline)]))
        return UIButton(configuration: look)
    }
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }

    convenience init(light: UInt32, dark: UInt32) {
        self.init { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) }
    }
}

/// A sign for a chat or a person: their initials, the logo's black on two of its bright colours. Round for a person,
/// a rounded square for a group.
final class AvatarView: UIView {
    private let fill = CAGradientLayer()
    private let letters = UILabel()
    private let picture = UIImageView()
    /// What this sign shows now: a picture that comes late for something else is not taken.
    private var showing = ""
    /// A group's sign has corners.
    var square = false { didSet { setNeedsLayout() } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        fill.startPoint = CGPoint(x: 0, y: 0)
        fill.endPoint = CGPoint(x: 1, y: 1)
        layer.addSublayer(fill)
        layer.cornerCurve = .continuous
        clipsToBounds = true
        letters.textAlignment = .center
        letters.textColor = Theme.onColour
        letters.adjustsFontSizeToFitWidth = true
        addSubview(letters)
        picture.contentMode = .scaleAspectFill
        addSubview(picture)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func layoutSubviews() {
        super.layoutSubviews()
        fill.frame = bounds
        letters.frame = bounds.insetBy(dx: 4, dy: 0)
        picture.frame = bounds
        layer.cornerRadius = square ? bounds.height * 0.3 : bounds.height / 2
        letters.font = Theme.font(bounds.height * 0.38, .bold, rounded: true)
    }

    /// A person's avatar (or their agent's) over the sign, once it is drawn; their initials until then.
    func show(person did: String, agent: String? = nil, name: String) {
        show(name: name, key: did)
        let who = did + "·" + (agent ?? "")
        showing = who
        if let face = AppDelegate.avatars.faceIfDrawn(of: did, agent: agent) { return take(face) }
        Task { @MainActor in
            let face = await AppDelegate.avatars.face(of: did, agent: agent)
            if self.showing == who, let face { self.take(face) }
        }
    }

    /// A group's photo over the sign: these people together.
    func show(group dids: [String], name: String, key: String) {
        show(name: name, key: key)
        guard !dids.isEmpty else { return }
        showing = key
        Task { @MainActor in
            let photo = await AppDelegate.avatars.group(of: dids)
            if self.showing == key, let photo { self.take(photo) }
        }
    }

    private func take(_ image: UIImage) {
        picture.image = image
        letters.isHidden = true
    }

    /// `key` decides the colours (an id: they stay when the name changes).
    func show(name: String, key: String) {
        showing = key
        picture.image = nil
        letters.isHidden = false
        let words = name.split(whereSeparator: { !$0.isLetter && !$0.isNumber })
        letters.text = words.prefix(2).compactMap { $0.first.map(String.init) }.joined().uppercased()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        fill.colors = Theme.fill(key)
        CATransaction.commit()
    }
}

/// A symbol on a tile of two of the logo's colours: what a mini app or a lens is shown by.
final class IconTile: UIView {
    private let fill = CAGradientLayer()
    private let symbol = UIImageView()

    init(symbol name: String, colours: [UIColor] = [Theme.mint, Theme.yellow]) {
        super.init(frame: .zero)
        fill.colors = colours.map(\.cgColor)
        fill.startPoint = CGPoint(x: 0, y: 0)
        fill.endPoint = CGPoint(x: 1, y: 1)
        layer.addSublayer(fill)
        layer.cornerCurve = .continuous
        clipsToBounds = true
        symbol.image = UIImage(systemName: name)
        symbol.tintColor = Theme.onColour
        symbol.contentMode = .scaleAspectFit
        addSubview(symbol)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func layoutSubviews() {
        super.layoutSubviews()
        fill.frame = bounds
        layer.cornerRadius = bounds.height * 0.28
        symbol.frame = bounds.insetBy(dx: bounds.width * 0.26, dy: bounds.height * 0.26)
    }
}

/// Weave's mark, drawn: three bands of its colours woven over one another on its black.
final class BrandMark: UIView {
    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func draw(_ rect: CGRect) {
        let side = min(rect.width, rect.height)
        let tile = UIBezierPath(roundedRect: CGRect(x: 0, y: 0, width: side, height: side), cornerRadius: side * 0.26)
        UIColor(hex: 0x000000).setFill()
        tile.fill()
        tile.addClip()
        let band = side * 0.2
        // Each band an arc of a large circle, as the logo's are; the later ones lie over the earlier.
        let arcs: [(UIColor, CGPoint, CGFloat, CGFloat, CGFloat)] = [
            (Theme.coral, CGPoint(x: side * 0.28, y: side * 1.05), side * 0.78, -.pi * 0.62, -.pi * 0.2),
            (Theme.yellow, CGPoint(x: side * 0.12, y: side * 0.1), side * 0.74, .pi * 0.02, .pi * 0.42),
            (Theme.mint, CGPoint(x: side * 1.12, y: side * 0.62), side * 0.74, .pi * 0.78, .pi * 1.22),
        ]
        for (colour, centre, radius, from, to) in arcs {
            let arc = UIBezierPath(arcCenter: centre, radius: radius, startAngle: from, endAngle: to, clockwise: true)
            arc.lineWidth = band + side * 0.05
            UIColor(hex: 0x000000).setStroke()
            arc.stroke()
            arc.lineWidth = band
            colour.setStroke()
            arc.stroke()
        }
    }
}
