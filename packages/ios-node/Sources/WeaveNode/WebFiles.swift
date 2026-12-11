import Foundation
import WebKit

/// The package's own pages for its web views (the component host, the frame around a view), at an address of their
/// own: `weave-app://host/…`. Next to them what build.ts put there (Weave Web's Worker for components, its
/// transpiler, Weave's own services), and a component's file where the node keeps it (`_component?file=`), which
/// must be inside the app's own storage.
final class WebFiles: NSObject, WKURLSchemeHandler {
    static let scheme = "weave-app"
    static func page(_ name: String) -> URL { URL(string: "\(scheme)://host/\(name)")! }

    private static let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "wasm": "application/wasm", "json": "application/json", "css": "text/css; charset=utf-8"]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, let file = WebFiles.file(for: url), let data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        // A component is WebAssembly whatever its file is called.
        let type = url.path == "/_component" ? "application/wasm" : WebFiles.types[file.pathExtension] ?? "application/octet-stream"
        let headers = ["Content-Type": type, "Content-Length": String(data.count), "Cache-Control": "no-store"]
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
            task.didFailWithError(URLError(.badServerResponse))
            return
        }
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    private static func file(for url: URL) -> URL? {
        if url.path == "/_component" {
            guard let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "file" })?.value else { return nil }
            let file = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
            let own = URL(fileURLWithPath: NSHomeDirectory()).standardizedFileURL.resolvingSymlinksInPath().path
            return file.path.hasPrefix(own + "/") ? file : nil
        }
        let name = String(url.path.dropFirst())
        guard !name.isEmpty, !name.split(separator: "/").contains("..") else { return nil }
        // The pages written here (Web), then what the build put next to them (host).
        for folder in ["Web", "host"] {
            if let root = Bundle.module.url(forResource: folder, withExtension: nil) {
                let file = root.appendingPathComponent(name)
                if FileManager.default.fileExists(atPath: file.path) { return file }
            }
        }
        return nil
    }
}

/// A web view's messages to an object it doesn't keep alive (a content controller holds its handlers for good).
final class WeakMessages: NSObject, WKScriptMessageHandler {
    private weak var to: WKScriptMessageHandler?
    init(_ to: WKScriptMessageHandler) { self.to = to }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        to?.userContentController(controller, didReceive: message)
    }
}

extension WKWebView {
    /// Call one of a page's functions with JSON values.
    func call(_ function: String, _ arguments: Any...) {
        let texts = arguments.map { value -> String in
            guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]), let text = String(data: data, encoding: .utf8) else { return "null" }
            return text
        }
        evaluateJavaScript("\(function)(\(texts.joined(separator: ",")))", completionHandler: nil)
    }
}
