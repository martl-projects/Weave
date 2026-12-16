import Foundation

/// The links in what people write: web addresses, Markdown's `[name](address)`, and Weave's own (a post, a place, a
/// person, an invitation), in the forms the desktop knows (renderMarkdown in apps/desktop/src/renderer/lib.ts, and the
/// addresses of packages/core/src/posts.ts). Only Foundation here: test/links.test.ts runs this on a Mac by itself.
enum LinkText {
    /// What a link leads to.
    enum Target: Equatable {
        /// A page, or an address to write to.
        case web(URL)
        /// A post, as the node's `post` takes it: its id, or its address (a project's own address gives the project).
        case post(String)
        /// A project, a group or a community, by its id.
        case place(String)
        /// A person, as the node's `profile` takes them: their address.
        case person(String)
        /// `weave:invite:…`, or `weave:knock:…` which asks the inviter first.
        case invite(String)
        /// An invitation that is a web page, for those who have no Weave yet: `https://…/j/<code>#<key>`.
        case welcome(String)
    }

    struct Part: Equatable {
        /// What stands there.
        let text: String
        var target: Target?
        /// The link whole, to open and to copy.
        var link: String?
    }

    private static let slug = "[a-z0-9-]*"
    private static let id = "[A-Za-z0-9_-]{4,}"
    private static let host = "https?://weave\\.localhost(?::\\d+)?/"
    private static let place = "(?:\(slug)~\(id)(?:/\(slug)/\(id))?|@\(slug)/\(id))(?:/\(slug))?"

    private static let named = regex("(?<!!)\\[([^\\[\\]\\n]{1,300})\\]\\(((?:https?://|weave:)[^\\s()]*(?:\\([^\\s()]*\\)[^\\s()]*)*)\\)")
    private static let own = regex("\(host)(?:@\(slug)~\(id)|\(place))/?|weave:(?:post|project|group|community|invite|knock):[A-Za-z0-9_-]+|(?<![\\w/~.@:-])\(slug)~\(id)/[a-z0-9-]+/\(id)(?:/\(slug))?(?![\\w~])")
    private static let person = regex("^\(host)@\(slug)~\(id)/?$")
    private static let post = regex("^\(host)\(place)/?$")
    private static let path = regex("^\(slug)~\(id)/[a-z0-9-]+/\(id)(?:/\(slug))?$")
    private static let welcome = regex("^https?://[^\\s/#?]+/j/[A-Za-z0-9]{8}#[A-Za-z0-9_-]{22}$")
    /// A web address without its `https://` counts where it can be nothing else: `www.…`, or a name with a path
    /// behind it. A name alone may as well be a file's (`README.md`).
    private static let bare = regex("^(?:www\\.\\S+|[a-z0-9-]+(?:\\.[a-z0-9-]+)+/\\S*)$", [.caseInsensitive])
    /// A link's name that is an address itself.
    private static let address = regex("^(?:https?://\\S+|[a-z0-9-]+(?:\\.[a-z0-9-]+)+(?:/\\S*)?)$", [.caseInsensitive])
    private static let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    private static func regex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    private static func fits(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    /// Where a link leads, or nil for what is none (or one this app does nothing with).
    static func target(of link: String) -> Target? {
        if link.hasPrefix("weave:") {
            let said = link.split(separator: ":", maxSplits: 2).map(String.init)
            guard said.count == 3, said[2].range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
            switch said[1] {
            case "post": return .post(said[2])
            case "project", "group", "community": return .place(said[2])
            case "invite", "knock": return .invite(link)
            default: return nil
            }
        }
        if fits(person, link) { return .person(link) }
        if fits(post, link) { return .post(link) }
        if fits(path, link) { return .post("http://weave.localhost:7710/" + link) }
        if fits(welcome, link) { return .welcome(link) }
        guard let url = URL(string: link), let scheme = url.scheme?.lowercased() else { return nil }
        if scheme == "http" || scheme == "https" { return (url.host ?? "").isEmpty ? nil : .web(url) }
        return scheme == "mailto" ? .web(url) : nil
    }

    /// A text as what is written and the links between.
    static func parts(_ text: String) -> [Part] {
        let whole = text as NSString
        let all = NSRange(location: 0, length: whole.length)
        var found: [(range: NSRange, part: Part)] = []
        func free(_ range: NSRange) -> Bool { !found.contains { NSIntersectionRange($0.range, range).length > 0 } }
        for match in named.matches(in: text, range: all) {
            let link = whole.substring(with: match.range(at: 2))
            guard let target = target(of: link) else { continue }
            found.append((match.range, Part(text: honest(whole.substring(with: match.range(at: 1)), target), target: target, link: link)))
        }
        for match in own.matches(in: text, range: all) where free(match.range) {
            let link = whole.substring(with: match.range)
            guard let target = target(of: link) else { continue }
            found.append((match.range, Part(text: name(of: target, link), target: target, link: link)))
        }
        for match in detector?.matches(in: text, range: all) ?? [] where free(match.range) {
            guard var url = match.url else { continue }
            var range = match.range
            var written = whole.substring(with: range)
            // The bracket that closes around an address isn't the address's: one more ")" than it opened.
            while written.hasSuffix(")"), written.filter({ $0 == ")" }).count > written.filter({ $0 == "(" }).count, let less = URL(string: String(url.absoluteString.dropLast())) {
                written.removeLast()
                range.length -= 1
                url = less
            }
            if !written.contains("://"), url.scheme != "mailto" {
                guard fits(bare, written), let safe = URL(string: "https://" + written) else { continue }
                url = safe
            }
            guard let target = target(of: url.absoluteString) else { continue }
            found.append((range, Part(text: name(of: target, written), target: target, link: url.absoluteString)))
        }
        var parts: [Part] = []
        var from = 0
        for (range, part) in found.sorted(by: { $0.range.location < $1.range.location }) {
            if range.location > from { parts.append(Part(text: whole.substring(with: NSRange(location: from, length: range.location - from)))) }
            parts.append(part)
            from = range.location + range.length
        }
        if from < whole.length { parts.append(Part(text: whole.substring(from: from))) }
        return parts
    }

    /// A text as a line of a list shows it: its links by what they are called.
    static func plain(_ text: String) -> String { parts(text).map(\.text).joined() }

    /// A link's name that is an address itself must be the link's own: `[bank.de](https://elsewhere.com)` says where it
    /// really goes.
    private static func honest(_ name: String, _ target: Target) -> String {
        guard case .web(let url) = target, let host = url.host?.lowercased() else { return name }
        let word = name.trimmingCharacters(in: .whitespaces).lowercased()
        guard fits(address, word) else { return name }
        func bare(_ host: String) -> String { host.hasPrefix("www.") ? String(host.dropFirst(4)) : host }
        let said = URL(string: word.contains("://") ? word : "https://" + word)?.host
        return said.map(bare) == bare(host) ? name : short(url.absoluteString)
    }

    /// What a link without a name of its own is called in a line: an invitation is hundreds of characters of nothing
    /// to read, a web address goes without its `https://` and not on for lines.
    private static func name(of target: Target, _ written: String) -> String {
        switch target {
        case .web: return short(written)
        case .invite, .welcome: return "invitation"
        case .place: return "place"
        case .person(let address): return address.split(separator: "/").last.map { String($0.prefix { $0 != "~" }) } ?? "person"
        case .post(let ref):
            // An address ends with the title, in words; without one it is a post, or the project itself.
            let path = ref.split(separator: "/").map(String.init)
            guard let first = path.firstIndex(where: { $0.contains("~") || $0.hasPrefix("@") }) else { return "post" }
            let rest = Array(path[first...])
            if rest.count == 1 { return rest[0].split(separator: "~").first.map(String.init) ?? "project" }
            let title = rest.dropFirst(rest[0].hasPrefix("@") ? 2 : 3).first
            return title.map { $0.replacingOccurrences(of: "-", with: " ") } ?? "post"
        }
    }

    private static func short(_ address: String) -> String {
        var text = address
        for start in ["https://", "http://", "mailto:"] where text.lowercased().hasPrefix(start) { text = String(text.dropFirst(start.count)) }
        if text.hasSuffix("/") { text.removeLast() }
        return text.count > 60 ? text.prefix(59) + "…" : text
    }
}
