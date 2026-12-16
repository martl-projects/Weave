import BareKit
import Foundation
import Security

/// A whole Weave node inside an iOS app: the person's account as one more of their devices, its own connections to
/// peers, its home in the app's private storage. No web view and no computer: an app talks to it with `call`, and
/// hears what happens through `onEvent`.
///
/// The node is the phone app's worker with a node of its own (apps/mobile/worklet/own.ts), run on Bare; this class
/// starts it and carries its lines (one JSON message per line, as that file's head lists them).
///
/// One node per app: every app that embeds this package has its own home. An account comes to it with a link from one
/// of the person's computers (Keys & devices, Link a browser) or with their 24 words: `restore`.
public final class WeaveNode {
    /// What the node answered instead of a result.
    public struct Failure: Error, LocalizedError {
        public let message: String
        /// The error's name where the node gave one (a text the screens translate), and its values.
        public let name: String?
        public let values: [String: Any]?
        public var errorDescription: String? { message }
    }

    /// Whether the node has an account, and whose.
    public struct State {
        public let hasAccount: Bool
        public let name: String?
    }

    /// How far an account from a link is: fetching its handover, then taking it, so much of so much.
    public struct Restoring {
        public let stage: String
        public let done: Int?
        public let total: Int?
    }

    /// A network other than the public one: a check's own DHT (its nodes as "host:port"), and the relay to go through
    /// where no peer is reached directly. An app leaves this out.
    public struct Network {
        public var bootstrap: [String]
        public var relay: String?
        /// The storage node the phone takes an account at for its pushes; without one a network of its own has none.
        public var storage: String?
        public init(bootstrap: [String], relay: String? = nil, storage: String? = nil) {
            self.bootstrap = bootstrap
            self.relay = relay
            self.storage = storage
        }
    }

    /// What happens on the node (a message came, a place changed), as the node's feed gives it. On the main queue.
    public var onEvent: (([String: Any]) -> Void)?
    /// While an account comes with a link. On the main queue.
    public var onRestoring: ((Restoring) -> Void)?
    /// What the node wrote to its console (how long opening took, why it isn't online): level and text.
    public var onLog: ((String, String) -> Void)?
    /// Lines for a component host (a chat's widget, a board's lens: `service`, `serviceCall`, `serviceStop`). The node
    /// runs no WebAssembly itself on a phone; whoever shows widgets takes these.
    public var onComponent: (([String: Any]) -> Void)?

    private var worklet: BareWorklet?
    private var ipc: BareIPC?
    private var partial = Data()
    private var outbox: [Data] = []
    private var writing = false
    private var next = 1
    private var waiting: [Int: CheckedContinuation<Any, Error>] = [:]
    /// IPC callbacks come on bare-kit's own queue; everything here goes through this one.
    private let queue = DispatchQueue(label: "app.weave.node")

    public init() {}

    /// Start the node with its home in `home` (made if it isn't there; by default the app's Application Support). An
    /// account that is there opens; without one, `state()` says so and `restore` brings one.
    /// `shared`: a folder the app shares with its notification extension (an app group's). The node keeps the push
    /// keys there and nothing else, so the extension can open a notice while the app is closed.
    public func start(home: URL? = nil, network: Network? = nil, shared: URL? = nil, pushNode: URL? = nil) throws {
        guard worklet == nil else { return }
        guard let url = Bundle.module.url(forResource: "worklet.ios", withExtension: "bundle"),
              let source = try? Data(contentsOf: url),
              let worklet = BareWorklet(configuration: nil)
        else { throw Failure(message: "the node's bundle is missing from the app", name: nil, values: nil) }
        // The name's extension tells Bare that this is a bundle.
        worklet.start("/worklet.bundle", source: source, arguments: [])
        guard let ipc = BareIPC(worklet: worklet) else { throw Failure(message: "the node didn't start", name: nil, values: nil) }
        self.worklet = worklet
        self.ipc = ipc
        ipc.readable = { [weak self] _ in self?.queue.async { self?.drain() } }

        let dir = (home ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("weave")).path
        // appNet: the node's own requests to a platform come here and go out over the phone's network (sendForNode).
        var first: [String: Any] = ["op": "start", "dir": dir, "appNet": true]
        // The key of this device that seals the home's key: in the Keychain, never in a backup or on another device.
        if let key = WeaveNode.deviceKey() { first["deviceKey"] = key.base64EncodedString() }
        if let shared { first["shared"] = shared.path }
        if let pushNode { first["pushNode"] = pushNode.absoluteString }
        if let network {
            first["bootstrap"] = network.bootstrap.compactMap { address -> [String: Any]? in
                let parts = address.split(separator: ":")
                guard parts.count == 2, let port = Int(parts[1]) else { return nil }
                return ["host": String(parts[0]), "port": port]
            }
            if let relay = network.relay { first["relay"] = relay }
            if let storage = network.storage { first["storage"] = storage }
        }
        send(first)
    }

    /// iOS suspends an app in the background; the node stops with it and goes on when the app is in front again.
    public func suspend() { worklet?.suspend() }
    public func resume() {
        worklet?.resume()
        send(["op": "wake"])
    }

    /// Apple's token for pushes to this app (from `didRegisterForRemoteNotificationsWithDeviceToken`), or nil when
    /// the person turned them off: the node registers it at its storage node and hands out addresses to push to. A
    /// phone without an account at a storage node takes one at Weave Web's, which then holds its places, sealed.
    /// `sandbox`: a development build, whose pushes go through Apple's sandbox.
    public func push(token: Data?, sandbox: Bool) {
        var message: [String: Any] = ["op": "push", "sandbox": sandbox]
        if let token { message["token"] = token.map { String(format: "%02x", $0) }.joined() }
        send(message)
    }

    // MARK: - Asking the node

    public func state() async throws -> State {
        let answer = try await ask("state") as? [String: Any]
        return State(hasAccount: answer?["hasIdentity"] as? Bool ?? false, name: answer?["name"] as? String)
    }

    /// The person's account, onto this device: with a link from one of their computers (it works once, for 15
    /// minutes), or with their 24 words (then one of their devices has to be online).
    public func restore(_ linkOrWords: String) async throws {
        _ = try await ask("restore", ["words": linkOrWords])
    }

    /// Leave this device: everything of the account here goes; the account stays with the person's other devices.
    public func leave() async throws {
        _ = try await ask("leave")
    }

    /// One of the node's methods (packages/node: `spaces`, `messages`, `say`, …), with its arguments as JSON values.
    @discardableResult
    public func call(_ method: String, _ args: [Any] = []) async throws -> Any {
        try await ask("call", ["method": method, "args": args])
    }

    /// The same, decoded: `let spaces: [Space] = try await node.call("spaces")`.
    public func call<T: Decodable>(_ method: String, _ args: [Any] = [], as type: T.Type = T.self) async throws -> T {
        let answer = try await call(method, args)
        let data = try JSONSerialization.data(withJSONObject: answer, options: [.fragmentsAllowed])
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// A line to the node that asks nothing (what a component said, the app's registration for pushes).
    public func tell(_ message: [String: Any]) { send(message) }

    public func ask(_ op: String, _ fields: [String: Any] = [:]) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard self.ipc != nil else { return continuation.resume(throwing: Failure(message: "the node isn't started", name: nil, values: nil)) }
                let id = self.next
                self.next += 1
                self.waiting[id] = continuation
                var message = fields
                message["id"] = id
                message["op"] = op
                self.write(message)
            }
        }
    }

    // MARK: - The line

    private func send(_ message: [String: Any]) {
        queue.async { self.write(message) }
    }

    /// On the queue. Writes go out one at a time: a write may be partial and finish later.
    private func write(_ message: [String: Any]) {
        guard let line = try? JSONSerialization.data(withJSONObject: message) else { return }
        outbox.append(line + Data("\n".utf8))
        if !writing { flush() }
    }

    private func flush() {
        guard let ipc, !outbox.isEmpty else {
            writing = false
            return
        }
        writing = true
        ipc.write(outbox.removeFirst()) { [weak self] _ in
            self?.queue.async { self?.flush() }
        }
    }

    /// Whole lines from the node, each to whoever waits for it.
    private func drain() {
        guard let ipc else { return }
        while let data = ipc.read() {
            if data.isEmpty {
                // The node closed its end.
                ipc.readable = nil
                for (_, continuation) in waiting { continuation.resume(throwing: Failure(message: "the node ended", name: nil, values: nil)) }
                waiting.removeAll()
                return
            }
            partial.append(data)
            while let end = partial.firstIndex(of: UInt8(ascii: "\n")) {
                let line = partial[partial.startIndex..<end]
                partial.removeSubrange(partial.startIndex...end)
                if let message = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] { take(message) }
            }
        }
    }

    private func take(_ message: [String: Any]) {
        if let id = message["id"] as? Int {
            guard let continuation = waiting.removeValue(forKey: id) else { return }
            if let error = message["error"] as? String {
                continuation.resume(throwing: Failure(message: error, name: message["name"] as? String, values: message["values"] as? [String: Any]))
            } else {
                continuation.resume(returning: message["result"] ?? NSNull())
            }
        } else if let event = message["event"] as? [String: Any] {
            DispatchQueue.main.async { self.onEvent?(event) }
        } else if let restoring = message["restoring"] as? [String: Any] {
            let said = Restoring(stage: restoring["stage"] as? String ?? "", done: restoring["done"] as? Int, total: restoring["total"] as? Int)
            DispatchQueue.main.async { self.onRestoring?(said) }
        } else if let log = message["log"] as? [String: Any] {
            onLog?(log["level"] as? String ?? "log", log["text"] as? String ?? "")
        } else if let fatal = message["fatal"] as? String {
            onLog?("error", fatal)
        } else if let net = message["net"] as? [String: Any] {
            sendForNode(net)
        } else if message["service"] != nil || message["serviceCall"] != nil || message["serviceStop"] != nil {
            DispatchQueue.main.async { self.onComponent?(message) }
        }
    }

    /// Requests of the node's own (a sign-in with a code at a platform): HTTPS only, nothing kept between them.
    private static let out: URLSession = {
        let plain = URLSessionConfiguration.ephemeral
        plain.httpCookieStorage = nil
        plain.urlCache = nil
        plain.httpShouldSetCookies = false
        plain.timeoutIntervalForRequest = 30
        return URLSession(configuration: plain)
    }()

    /// The node asked for a request to go out: sent over the phone's own network, and answered with how it went.
    private func sendForNode(_ net: [String: Any]) {
        guard let nid = net["nid"] as? Int else { return }
        guard let address = (net["url"] as? String).flatMap({ URL(string: $0) }), address.scheme == "https", let method = net["method"] as? String else {
            return send(["op": "netAnswer", "nid": nid, "error": "only HTTPS"])
        }
        var request = URLRequest(url: address)
        request.httpMethod = method
        for pair in net["headers"] as? [[String]] ?? [] where pair.count == 2 { request.addValue(pair[1], forHTTPHeaderField: pair[0]) }
        if let body = (net["body"] as? String).flatMap({ Data(base64Encoded: $0) }) { request.httpBody = body }
        let began = Date()
        onLog?("log", "net: \(method) \(address.host ?? "?") goes out for the node")
        WeaveNode.out.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            self.onLog?("log", "net: \(address.host ?? "?") \((response as? HTTPURLResponse).map { "answered \($0.statusCode)" } ?? "failed: \(error?.localizedDescription ?? "no answer")") after \(Int(Date().timeIntervalSince(began) * 1000)) ms")
            guard let http = response as? HTTPURLResponse, let data else {
                return self.send(["op": "netAnswer", "nid": nid, "error": error?.localizedDescription ?? "no answer"])
            }
            let fields = http.allHeaderFields.compactMap { name, value -> [String]? in
                guard let name = name as? String, let value = value as? String else { return nil }
                return [name, value]
            }
            self.send(["op": "netAnswer", "nid": nid, "status": http.statusCode, "headers": fields, "body": data.base64EncodedString()])
        }.resume()
    }

    // MARK: - The device's key

    /// This device's key for the node's home: made once, kept in the Keychain for this device only. It can be read
    /// once the phone was unlocked after starting, so a message can wake the app while the screen is locked.
    private static func deviceKey() -> Data? {
        let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.weave.home", kSecAttrAccount as String: "device-key"]
        var found: CFTypeRef?
        let read = SecItemCopyMatching(item.merging([kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]) { $1 } as CFDictionary, &found)
        if read == errSecSuccess, let key = found as? Data, key.count == 32 { return key }
        guard read == errSecItemNotFound else { return nil }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        let key = Data(bytes)
        let added = SecItemAdd(item.merging([kSecValueData as String: key, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 } as CFDictionary, nil)
        return added == errSecSuccess ? key : nil
    }
}
