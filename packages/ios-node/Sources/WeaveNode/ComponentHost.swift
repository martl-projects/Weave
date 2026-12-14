import UIKit
import WebKit

/// Where the node's WebAssembly components run in an app: a chat's widgets, a board's lenses, and Weave's own
/// services (unread marks, Spotlight). The node runs none itself on an iPhone; a web view does. So the app keeps one
/// that nobody sees, with a page that starts a Worker for each component (Web/host.js), and this carries the node's
/// lines there and back.
///
/// One per node, made once the node is started, with its `view` somewhere in the app's window (a web view outside of
/// any window is put to sleep):
///
///     let host = ComponentHost(node: node)
///     window.addSubview(host.view)
public final class ComponentHost: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    /// The web view the components run in: 1×1 and see-through. Put it into the app's window.
    public let view: WKWebView
    private weak var node: WeaveNode?
    private var loaded = false
    /// What runs in the page, by key.
    private var running = Set<String>()
    /// What the node said before the page was there.
    private var early: [[String: Any]] = []

    public init(node: WeaveNode) {
        let configuration = WKWebViewConfiguration()
        let files = WebFiles()
        // A component's call to its host: the node answers it (its runtime knows what this component may ask).
        files.calls = { [weak node] key, asked in
            do {
                guard let node, let answer = try await node.ask("serviceHost", ["key": key, "call": String(data: asked, encoding: .utf8) ?? ""]) as? String else { throw WeaveNode.Failure(message: "the node is gone", name: nil, values: nil) }
                return Data(answer.utf8)
            } catch {
                return (try? JSONSerialization.data(withJSONObject: ["error": error.localizedDescription])) ?? Data(#"{"error":"it failed"}"#.utf8)
            }
        }
        configuration.setURLSchemeHandler(files, forURLScheme: WebFiles.scheme)
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
        web.alpha = 0
        web.isUserInteractionEnabled = false
        view = web
        self.node = node
        super.init()
        view.configuration.userContentController.add(WeakMessages(self), name: "host")
        view.navigationDelegate = self
        node.onComponent = { [weak self] message in self?.take(message) }
        view.load(URLRequest(url: WebFiles.page("host.html")))
    }

    /// A line of the node's for a component: start it, call it, stop it.
    private func take(_ message: [String: Any]) {
        if let key = (message["service"] as? [String: Any])?["key"] as? String { running.insert(key) }
        if let key = message["serviceStop"] as? String { running.remove(key) }
        guard loaded else {
            early.append(message)
            return
        }
        view.call("weaveHost.take", message)
    }

    public func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        // Only the package's own page: a component's Worker has no way here, and nothing else is ever loaded.
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == WebFiles.scheme else { return }
        guard let text = message.body as? String, let said = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return }
        if said["loaded"] != nil {
            loaded = true
            let waited = early
            early = []
            for line in waited { view.call("weaveHost.take", line) }
        } else if let log = said["log"] as? String {
            node?.onLog?("log", "components: " + log)
        } else if said["op"] as? String == "service" {
            node?.tell(said)
        }
    }

    /// iOS ended the page's process (memory, or a crash of its own): the node hears that what ran there is gone, so
    /// its calls end now and not at their time limit, and the page comes again for what is started next.
    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        node?.onLog?("error", "components: their page was ended by iOS, loading it again")
        for key in running { node?.tell(["op": "service", "key": key, "type": "failed", "error": "the page it ran in was ended"]) }
        running = []
        loaded = false
        view.load(URLRequest(url: WebFiles.page("host.html")))
    }
}
