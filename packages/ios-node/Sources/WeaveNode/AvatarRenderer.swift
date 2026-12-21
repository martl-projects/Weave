import CryptoKit
import UIKit
import WebKit

/// Everyone's avatar, as pictures for an app: a person's or an agent's head, and a group's photo. A figure is a few
/// numbers its person published; Weave avatar's renderer draws it (JavaScript and WebGL, the release every Weave
/// ships), so the app keeps a web view nobody sees for it (Web/avatars.js). Someone without a figure shows as the one
/// their key makes, the same everywhere. What was drawn is kept (in memory, and in the app's caches for the next
/// start).
///
/// One per node, with its `view` somewhere in the app's window:
///
///     let avatars = AvatarRenderer(node: node)
///     window.addSubview(avatars.view)
///     imageView.image = await avatars.face(of: did)
public final class AvatarRenderer: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    /// The web view the pictures are drawn in: 1×1 and see-through. Put it into the app's window.
    public let view: WKWebView
    private weak var node: WeaveNode?
    private var loaded = false
    private var next = 1
    private var waiting: [Int: CheckedContinuation<UIImage?, Never>] = [:]
    /// What to draw once the page is there.
    private var early: [(Int, [String: Any])] = []
    /// Whose figure is what: theirs, or NSNull when they have none.
    private var figures: [String: Any] = [:]
    private let pictures = NSCache<NSString, UIImage>()
    /// What is being drawn, by its key: asked for twice, drawn once.
    private var drawing: [String: Task<UIImage?, Never>] = [:]
    /// How often iOS ended the page: after a few times nothing more is drawn (a device whose WebGL can't).
    private var ended = 0
    private let folder: URL

    public init(node: WeaveNode) {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(WebFiles(), forURLScheme: WebFiles.scheme)
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
        web.alpha = 0
        web.isUserInteractionEnabled = false
        view = web
        self.node = node
        folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("weave-avatars")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        super.init()
        view.configuration.userContentController.add(WeakMessages(self), name: "avatars")
        view.navigationDelegate = self
        view.load(URLRequest(url: WebFiles.page("avatars.html")))
    }

    /// A person's head, or their agent's (its own figure, or its person's body with a screen for a head).
    @MainActor
    public func face(of did: String, agent: String? = nil) async -> UIImage? {
        let who = agent.map { "\(did)·\($0)" } ?? did
        await know(agent == nil ? [did] : [did, who])
        let own = figures[who] ?? NSNull()
        var job: [String: Any] = ["kind": "face", "did": did, "own": own]
        if let agent {
            job["agent"] = agent
            job["person"] = figures[did] ?? NSNull()
        }
        let image = await picture(job)
        if let image { faces[who] = image }
        return image
    }

    /// The same head at once, if it was drawn before in this run: a list that is laid out again shows it without
    /// a blink.
    @MainActor
    public func faceIfDrawn(of did: String, agent: String? = nil) -> UIImage? {
        faces[agent.map { "\(did)·\($0)" } ?? did]
    }

    private var faces: [String: UIImage] = [:]

    /// A sticker: a person (or their agent) in one of the renderer's scenes, close up ("hello": waving; "coffee": with
    /// a cup). `scenes()` says which there are.
    @MainActor
    public func sticker(of did: String, agent: String? = nil, scene: String, size: Int = 192, close: Bool = true) async -> UIImage? {
        let who = agent.map { "\(did)·\($0)" } ?? did
        await know(agent == nil ? [did] : [did, who])
        // Close up (head and shoulders, with what is around them), or all of the figure (a post's picture).
        var job: [String: Any] = ["kind": "sticker", "scene": scene, "size": size, "frame": close ? "close" : "full", "did": did, "own": figures[who] ?? NSNull()]
        if let agent {
            job["agent"] = agent
            job["person"] = figures[did] ?? NSNull()
        }
        let image = await picture(job)
        if let image { stickers["\(who)/\(scene)/\(close)"] = image }
        return image
    }

    /// The same sticker at once, if it was drawn before in this run.
    @MainActor
    public func stickerIfDrawn(of did: String, agent: String? = nil, scene: String, close: Bool = true) -> UIImage? {
        stickers["\(agent.map { "\(did)·\($0)" } ?? did)/\(scene)/\(close)"]
    }

    private var stickers: [String: UIImage] = [:]

    /// A scene a figure can be drawn in: its id (which stays for good) and what it says.
    public struct Scene {
        public let id: String
        public let label: String
    }

    /// The scenes the renderer has, in its order.
    @MainActor
    public func scenes() async -> [Scene] {
        if let known { return known }
        guard ended < 3 else { return [] }
        let found: [Scene] = await withCheckedContinuation { continuation in
            let id = next
            next += 1
            asked[id] = continuation
            if loaded { view.call("weaveAvatars.scenes", id) } else { earlyScenes.append(id) }
        }
        if !found.isEmpty { known = found }
        return found
    }

    /// A new figure, as the dice of the desktop's editor make one: to look at (`face(figure:)`) and to keep
    /// (`setProfile` with it as `avatar`).
    @MainActor
    public func roll() async -> [String: Any]? {
        guard ended < 3, loaded else { return nil }
        return await withCheckedContinuation { continuation in
            let id = next
            next += 1
            rolled[id] = continuation
            view.call("weaveAvatars.roll", id)
        }
    }

    /// The head of a figure nobody has yet.
    @MainActor
    public func face(figure: [String: Any]) async -> UIImage? {
        await picture(["kind": "face", "did": "", "own": figure])
    }

    private var rolled: [Int: CheckedContinuation<[String: Any]?, Never>] = [:]
    private var known: [Scene]?
    private var asked: [Int: CheckedContinuation<[Scene], Never>] = [:]
    private var earlyScenes: [Int] = []

    /// A group's photo: these people together (the first twelve), each as their figure.
    @MainActor
    public func group(of dids: [String], width: Int = 256, height: Int = 256) async -> UIImage? {
        let people = Array(dids.prefix(12))
        guard !people.isEmpty else { return nil }
        await know(people)
        return await picture(["kind": "group", "people": people.map { ["did": $0, "figure": figures[$0] ?? NSNull()] }, "width": width, "height": height])
    }

    /// Someone changed their figure: asked again the next time.
    @MainActor
    public func forget(_ did: String) {
        for key in figures.keys where key == did || key.hasPrefix(did + "·") {
            figures.removeValue(forKey: key)
            faces.removeValue(forKey: key)
        }
        stickers = stickers.filter { !$0.key.hasPrefix(did) }
    }

    /// The figures of these (did, or "did·agent"), asked of the node once.
    @MainActor
    private func know(_ whose: [String]) async {
        let unknown = whose.filter { figures[$0] == nil }
        guard !unknown.isEmpty else { return }
        let found = (try? await node?.call("avatars", [unknown]) as? [String: Any]) ?? [:]
        for who in unknown { figures[who] = found[who] ?? NSNull() }
    }

    /// The picture of a job: kept, or drawn now. Its key is all that decides how it looks.
    @MainActor
    private func picture(_ job: [String: Any]) async -> UIImage? {
        guard let text = try? JSONSerialization.data(withJSONObject: job, options: [.sortedKeys]) else { return nil }
        let key = SHA256.hash(data: text).map { String(format: "%02x", $0) }.joined()
        if let image = pictures.object(forKey: key as NSString) { return image }
        let file = folder.appendingPathComponent(key + ".png")
        if let data = try? Data(contentsOf: file), let image = UIImage(data: data, scale: 2) {
            pictures.setObject(image, forKey: key as NSString)
            return image
        }
        if let task = drawing[key] { return await task.value }
        guard ended < 3 else { return nil }
        let task = Task { @MainActor () -> UIImage? in
            await withCheckedContinuation { continuation in
                let id = self.next
                self.next += 1
                self.waiting[id] = continuation
                if self.loaded { self.view.call("weaveAvatars.draw", id, job) } else { self.early.append((id, job)) }
            }
        }
        drawing[key] = task
        let image = await task.value
        drawing[key] = nil
        if let image {
            pictures.setObject(image, forKey: key as NSString)
            try? image.pngData()?.write(to: file, options: .atomic)
        }
        return image
    }

    public func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == WebFiles.scheme else { return }
        guard let text = message.body as? String, let said = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return }
        if said["loaded"] != nil {
            loaded = true
            let jobs = early
            early = []
            for (id, job) in jobs { view.call("weaveAvatars.draw", id, job) }
            for id in earlyScenes { view.call("weaveAvatars.scenes", id) }
            earlyScenes = []
            return
        }
        if let id = said["id"] as? Int, let continuation = asked.removeValue(forKey: id) {
            let scenes = (said["scenes"] as? [[String: Any]] ?? []).compactMap { scene -> Scene? in
                guard let id = scene["id"] as? String else { return nil }
                return Scene(id: id, label: scene["label"] as? String ?? id)
            }
            continuation.resume(returning: scenes)
            return
        }
        if let id = said["id"] as? Int, let continuation = rolled.removeValue(forKey: id) {
            continuation.resume(returning: said["figure"] as? [String: Any])
            return
        }
        guard let id = said["id"] as? Int, let continuation = waiting.removeValue(forKey: id) else { return }
        if let error = said["error"] as? String { node?.onLog?("error", "avatars: " + error) }
        // A PNG as a data: address.
        let url = said["url"] as? String ?? ""
        let data = url.range(of: "base64,").flatMap { Data(base64Encoded: String(url[$0.upperBound...])) }
        continuation.resume(returning: data.flatMap { UIImage(data: $0, scale: 2) })
    }

    /// iOS ended the page's process: who waited gets nothing, and the page comes again.
    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        node?.onLog?("error", "avatars: their page was ended by iOS, loading it again")
        ended += 1
        let gone = waiting
        waiting = [:]
        for continuation in gone.values { continuation.resume(returning: nil) }
        let unanswered = asked
        asked = [:]
        for continuation in unanswered.values { continuation.resume(returning: []) }
        loaded = false
        view.load(URLRequest(url: WebFiles.page("avatars.html")))
    }
}
