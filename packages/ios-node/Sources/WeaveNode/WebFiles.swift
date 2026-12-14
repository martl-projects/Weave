import Foundation
import WebKit

/// The package's own pages for its web views (the component host, the frame around a view), at an address of their
/// own: `weave-app://host/…`. Next to them what build.ts put there (Weave Web's Worker for components, its
/// transpiler, Weave's own services), and a component's file where the node keeps it (`_component?file=`), which
/// must be inside the app's own storage. And where a component's Worker calls its host (`_call?key=`): a request
/// that waits until the node has answered.
final class WebFiles: NSObject, WKURLSchemeHandler {
    static let scheme = "weave-app"
    static func page(_ name: String) -> URL { URL(string: "\(scheme)://host/\(name)")! }

    /// A component's call to its host (its key, what it asked as JSON) and the answer as JSON: only the component
    /// host's pages have this; the frame around a view has none, and is refused.
    var calls: ((String, Data) async -> Data)?
    /// The calls that wait for their answer now.
    private var open = Set<ObjectIdentifier>()

    /// Requests out for components: nothing kept between them (no cookies, no cache), and a redirect is the answer
    /// itself, never followed, so it can't lead to a host its contract doesn't name.
    private static let out: URLSession = {
        let plain = URLSessionConfiguration.ephemeral
        plain.httpCookieStorage = nil
        plain.urlCache = nil
        plain.httpShouldSetCookies = false
        plain.timeoutIntervalForRequest = 60
        return URLSession(configuration: plain, delegate: NoRedirects(), delegateQueue: nil)
    }()
    /// The most one answer may be: it stands in memory whole on its way to the component.
    private static let most = 128 * 1024 * 1024

    private func fetch(key: String, what: Data?, body: Data?) async throws -> (HTTPURLResponse, Data) {
        func refuse(_ why: String) -> Error { NSError(domain: "WeaveNode", code: 1, userInfo: [NSLocalizedDescriptionKey: why]) }
        guard let calls else { throw refuse("a service here reaches nothing") }
        guard let what, let said = try? JSONSerialization.jsonObject(with: what) as? [String: Any], let method = said["method"] as? String,
              let address = (said["url"] as? String).flatMap({ URL(string: $0) }), let host = address.host?.lowercased()
        else { throw refuse("not a request") }
        guard address.scheme == "https", address.port == nil || address.port == 443 else { throw refuse("only HTTPS, on its usual port") }
        // The node says whether its contract names this host; and no name leads to this phone or its networks.
        let asked = try JSONSerialization.data(withJSONObject: ["name": "reach", "args": [host]])
        let allowed = try? JSONSerialization.jsonObject(with: await calls(key, asked)) as? [String: Any]
        if let why = allowed?["error"] as? String { throw refuse(why) }
        guard allowed != nil else { throw refuse("the node didn't say whether it may reach \(host)") }
        guard !WebFiles.nearby(host) else { throw refuse("\(host) is on this phone's networks") }
        var request = URLRequest(url: address)
        request.httpMethod = method
        for pair in said["headers"] as? [[String]] ?? [] where pair.count == 2 { request.addValue(pair[1], forHTTPHeaderField: pair[0]) }
        if let body, !body.isEmpty, method != "GET", method != "HEAD" { request.httpBody = body }
        let (data, response) = try await WebFiles.out.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw refuse("no answer") }
        guard data.count <= WebFiles.most else { throw refuse("the answer is larger than a service takes here") }
        return (http, data)
    }

    /// Whether a host's name leads to this phone or its networks (as packages/node's runtime refuses them), or nowhere.
    private static func nearby(_ host: String) -> Bool {
        var hints = addrinfo()
        hints.ai_socktype = SOCK_STREAM
        var found: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, nil, &hints, &found) == 0, let first = found else { return true }
        defer { freeaddrinfo(found) }
        var any = false
        var next: UnsafeMutablePointer<addrinfo>? = first
        while let info = next {
            next = info.pointee.ai_next
            guard let address = info.pointee.ai_addr else { continue }
            any = true
            if info.pointee.ai_family == AF_INET {
                let ip = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
                let a = ip >> 24, b = (ip >> 16) & 0xff
                if a == 0 || a == 10 || a == 127 || (a == 100 && b >= 64 && b < 128) || (a == 169 && b == 254) || (a == 172 && b >= 16 && b < 32) || (a == 192 && b == 168) || a >= 224 { return true }
            } else if info.pointee.ai_family == AF_INET6 {
                let bytes = address.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { withUnsafeBytes(of: $0.pointee.sin6_addr) { Array($0) } }
                let loopback = bytes.dropLast().allSatisfy { $0 == 0 } && (bytes.last == 1 || bytes.last == 0)
                // An IPv4 address written as IPv6 is refused whole: nothing public is named that way.
                let mapped = bytes[0..<10].allSatisfy { $0 == 0 } && bytes[10] == 0xff && bytes[11] == 0xff
                if loopback || mapped || (bytes[0] & 0xfe) == 0xfc || (bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80) || bytes[0] == 0xff { return true }
            } else {
                return true
            }
        }
        return !any
    }

    private static let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "wasm": "application/wasm", "json": "application/json", "css": "text/css; charset=utf-8"]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        // A component's call to its host: answered by the node, while its Worker waits.
        if let url = task.request.url, url.path == "/_call" {
            let key = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "key" })?.value ?? ""
            let asked = task.request.httpBody ?? Data()
            let id = ObjectIdentifier(task)
            open.insert(id)
            Task { @MainActor in
                let answer = await self.calls?(key, asked) ?? Data(#"{"error":"a service here calls nothing"}"#.utf8)
                // Its Worker was ended meanwhile: the task is gone, and saying anything to it would be an error.
                guard self.open.remove(id) != nil else { return }
                guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json", "Content-Length": String(answer.count), "Cache-Control": "no-store"]) else {
                    task.didFailWithError(URLError(.badServerResponse))
                    return
                }
                task.didReceive(response)
                task.didReceive(answer)
                task.didFinish()
            }
            return
        }
        // A component's request out: sent from here over the phone's own network, once the node let its host pass.
        if let url = task.request.url, url.path == "/_net" {
            let key = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "key" })?.value ?? ""
            let what = task.request.value(forHTTPHeaderField: "X-Weave-Request").flatMap { Data(base64Encoded: $0) }
            let body = task.request.httpBody
            let id = ObjectIdentifier(task)
            open.insert(id)
            Task { @MainActor in
                var status = 200
                var headers = ["Content-Type": "application/octet-stream", "Cache-Control": "no-store"]
                var answer: Data
                do {
                    let (response, data) = try await self.fetch(key: key, what: what, body: body)
                    let fields = response.allHeaderFields.compactMap { name, value -> [String]? in
                        guard let name = name as? String, let value = value as? String else { return nil }
                        return [name.lowercased(), value]
                    }
                    headers["X-Weave-Status"] = String(response.statusCode)
                    headers["X-Weave-Headers"] = try JSONSerialization.data(withJSONObject: fields).base64EncodedString()
                    answer = data
                } catch {
                    status = 502
                    answer = Data(error.localizedDescription.utf8)
                }
                guard self.open.remove(id) != nil else { return }
                headers["Content-Length"] = String(answer.count)
                guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
                    task.didFailWithError(URLError(.badServerResponse))
                    return
                }
                task.didReceive(response)
                task.didReceive(answer)
                task.didFinish()
            }
            return
        }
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

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        open.remove(ObjectIdentifier(task))
    }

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

/// A redirect is given back as the answer, not followed.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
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
