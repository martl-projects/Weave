import UIKit
import WebKit

/// A view of Weave's in an app: a chat's widget (mini app) or a board's lens. Its renderer is a small site of its
/// release, served by the node on this phone and shown in a sandboxed frame; it gets the state its component folded
/// and asks for actions, which the app does with the person's rights (Web/frame.js: the lens protocol).
///
///     let frame = WeaveFrameView(node: node, base: base)          // base: try await node.viewBase(release)
///     frame.act = { name, input in try await node.call("widgetAction", [["message": id, "action": name, "input": input]]) }
///     frame.show(["weave": "view", "state": state, "actions": actions, "widget": ["id": id, "title": title], "me": ["did": did], "can": WeaveFrameView.can])
public final class WeaveFrameView: UIView, WKScriptMessageHandler {
    /// What a view may ask of this app, for its view message's `can`.
    public static let can = ["picture", "attach"]

    /// Do one of the view's actions; throwing tells the view why not.
    public var act: ((_ name: String, _ input: Any) async throws -> Void)?
    /// The view asked to leave the full screen.
    public var onClose: (() -> Void)?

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

    /// What the view sees now (its view message): again whenever its state changed.
    public func show(_ view: [String: Any]) {
        latest = view
        web.call("weaveFrame.view", view)
    }

    public func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        // Only the package's page around the view: the view's own frame gets no word in here.
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == WebFiles.scheme else { return }
        guard let text = message.body as? String, let said = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return }
        if said["close"] != nil {
            onClose?()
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
