import CoreMotion
import UIKit
import WebKit

/// A view of Weave's in an app: a chat's widget (mini app) or a board's lens. Its renderer is a small site of its
/// release, served by the node on this phone and shown in a sandboxed frame; it gets the state its component folded
/// and asks for actions, which the app does with the person's rights (Web/frame.js: the lens protocol). A file the
/// view made for its member is offered in the phone's own sheet; how the phone is held is told to a view whose
/// manifest asks for it (`tilt`), while it is in sight.
///
///     let frame = WeaveFrameView(node: node, base: base)          // base: try await node.viewBase(release)
///     frame.act = { name, input in try await node.call("widgetAction", [["message": id, "action": name, "input": input]]) }
///     frame.show(["weave": "view", "state": state, "actions": actions, "widget": ["id": id, "title": title], "me": ["did": did], "can": WeaveFrameView.can])
public final class WeaveFrameView: UIView, WKScriptMessageHandler {
    /// What a view may ask of this app, for its view message's `can`.
    public static let can = ["picture", "attach", "save"]
    /// The same, for a view that may hear how the phone is held (its manifest's "tilt", as the node says it).
    public static func can(tilt: Bool) -> [String] { tilt ? can + ["tilt"] : can }

    /// Do one of the view's actions; throwing tells the view why not.
    public var act: ((_ name: String, _ input: Any) async throws -> Void)?
    /// The view asked to leave the full screen.
    public var onClose: (() -> Void)?
    /// The view asked to open a post (by its id).
    public var onOpen: ((String) -> Void)?

    /// One for all views: the phone's motion is read once, and told to whichever view asked.
    private static let motion = CMMotionManager()
    private var tilting = false

    private let web: WKWebView
    private weak var node: WeaveNode?
    private var latest: [String: Any]?
    private var loaded = false

    public init(node: WeaveNode, base: String) {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(WebFiles(), forURLScheme: WebFiles.scheme)
        configuration.allowsInlineMediaPlayback = true
        web = WKWebView(frame: .zero, configuration: configuration)
        self.node = node
        super.init(frame: .zero)
        web.configuration.userContentController.add(WeakMessages(self), name: "frame")
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.bounces = false
        web.translatesAutoresizingMaskIntoConstraints = false
        addSubview(web)
        NSLayoutConstraint.activate([web.topAnchor.constraint(equalTo: topAnchor), web.bottomAnchor.constraint(equalTo: bottomAnchor), web.leadingAnchor.constraint(equalTo: leadingAnchor), web.trailingAnchor.constraint(equalTo: trailingAnchor)])
        var page = URLComponents(url: WebFiles.page("frame.html"), resolvingAgainstBaseURL: false)!
        page.queryItems = [URLQueryItem(name: "src", value: base)]
        web.load(URLRequest(url: page.url!))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    deinit { if tilting { Self.motion.stopDeviceMotionUpdates() } }

    /// Out of sight, the view hears no more of how the phone is held.
    public override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil { tilt(false) }
    }

    /// How the phone is held, thirty times a second: degrees to the side (the right edge down is positive) and
    /// forward (flat is 0, upright 90), each rounded to half a degree: core's screenTilt for an upright screen. Where
    /// it points (the compass) is left out.
    private func tilt(_ on: Bool) {
        let motion = Self.motion
        guard on != tilting else { return }
        tilting = on
        guard on, motion.isDeviceMotionAvailable, window != nil else {
            tilting = false
            motion.stopDeviceMotionUpdates()
            return
        }
        motion.deviceMotionUpdateInterval = 1.0 / 30
        motion.startDeviceMotionUpdates(to: .main) { [weak self] said, _ in
            guard let self, self.tilting, let attitude = said?.attitude else { return }
            let half = { (radians: Double) in ((radians * 180 / .pi) * 2).rounded() / 2 }
            self.web.call("weaveFrame.tilt", half(attitude.roll), half(attitude.pitch))
        }
    }

    /// A file the view made (a PDF, say), offered in the phone's sheet: its member saves it, sends it on, or not.
    private func offer(name: String, type: String, data: Data) async throws {
        let ending = ["application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "text/plain": "txt", "text/csv": "csv"][type] ?? "bin"
        // A name with no path in it, and never empty.
        var plain = name.components(separatedBy: CharacterSet(charactersIn: "/\\:\u{0}")).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        if plain.isEmpty || plain.hasPrefix(".") { plain = "file" }
        plain = String(plain.prefix(80))
        if !plain.lowercased().hasSuffix("." + ending) { plain += "." + ending }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent(plain)
        try data.write(to: file)
        var responder: UIResponder? = self
        while let next = responder, !(next is UIViewController) { responder = next.next }
        guard let host = responder as? UIViewController else { throw WeaveNode.Failure(message: "nowhere to offer the file", name: nil, values: nil) }
        let done: Bool = await withCheckedContinuation { waiting in
            let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = self
            sheet.popoverPresentationController?.sourceRect = CGRect(x: self.bounds.midX, y: self.bounds.midY, width: 0, height: 0)
            sheet.completionWithItemsHandler = { _, completed, _, _ in
                try? FileManager.default.removeItem(at: folder)
                waiting.resume(returning: completed)
            }
            host.present(sheet, animated: true)
        }
        if !done { throw WeaveNode.Failure(message: "not saved", name: nil, values: nil) }
    }

    /// What the view sees now (its view message): again whenever its state changed.
    public func show(_ view: [String: Any]) {
        latest = view
        // Before the page around the view is there, nothing hears it: it gets the latest when it says it is ready.
        if loaded { web.call("weaveFrame.view", view) }
    }

    public func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        // Only the package's page around the view: the view's own frame gets no word in here.
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == WebFiles.scheme else { return }
        guard let text = message.body as? String, let said = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return }
        if said["ready"] != nil {
            loaded = true
            if let latest { web.call("weaveFrame.view", latest) }
            return
        }
        if said["close"] != nil {
            onClose?()
            return
        }
        if let post = said["open"] as? String {
            onOpen?(post)
            return
        }
        if let on = said["tilt"] as? Bool {
            tilt(on)
            return
        }
        guard let id = said["ask"] as? Int, let what = said["what"] as? String else { return }
        Task { @MainActor in
            do {
                var result: Any = NSNull()
                switch what {
                case "act":
                    guard let act = self.act, let name = said["name"] as? String else { throw WeaveNode.Failure(message: "this view can't act here", name: nil, values: nil) }
                    try await act(name, said["input"] ?? NSNull())
                case "blob":
                    result = try await self.need().call("blob", [said["ref"] ?? ""])
                case "attach":
                    result = try await self.need().call("putBlob", [["data": said["data"] ?? "", "type": said["type"] ?? ""]])
                case "save":
                    guard let type = said["type"] as? String, let text = said["data"] as? String, let data = Data(base64Encoded: text) else { throw WeaveNode.Failure(message: "no file", name: nil, values: nil) }
                    try await self.offer(name: said["name"] as? String ?? "", type: type, data: data)
                default:
                    throw WeaveNode.Failure(message: "this app can't do that yet", name: nil, values: nil)
                }
                self.web.call("weaveFrame.answer", id, result, NSNull())
            } catch {
                self.web.call("weaveFrame.answer", id, NSNull(), error.localizedDescription)
            }
        }
    }

    private func need() throws -> WeaveNode {
        guard let node else { throw WeaveNode.Failure(message: "the node is gone", name: nil, values: nil) }
        return node
    }
}

public extension WeaveNode {
    /// Where a release's view (a widget's, a lens's site) is served on this phone, for a `WeaveFrameView`.
    func viewBase(_ release: String) async throws -> String {
        guard let base = try await ask("lensBase", ["release": release]) as? String else { throw Failure(message: "the node serves no views", name: nil, values: nil) }
        return base
    }
}
