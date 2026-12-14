import UIKit
import WeaveNode

/// Files of messages, brought to this phone when their line is tapped: a small one whole (`blob`), a large one in
/// pieces (`fileRange`), written to disk as they come so that a video of two gigabytes never stands in memory. A
/// file that was brought stays (in the caches, which iOS may clear) and opens at once the next time; one that was
/// stopped part-way goes on from where it was.
@MainActor
final class ChatFiles {
    static let shared = ChatFiles()
    /// Said when a file's state changed; the object is its reference.
    static let changed = Notification.Name("ChatFilesChanged")
    /// How much is asked of the node at a time: it gives at most 4 MB, and a piece is base64 on its way here.
    private static let piece = 2 * 1024 * 1024

    enum State {
        case away
        case coming(Double)
        case here(URL)
        case failed(String)
    }

    private var coming: [String: Double] = [:]
    private var failed: [String: String] = [:]
    private var tasks: [String: Task<Void, Never>] = [:]

    /// Where a file is kept: a folder of its own by its reference, so that two files of one name don't meet.
    private func place(of file: Message.Attachment) -> URL {
        let folder = String(file.ref.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.suffix(48))
        let name = file.name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_")
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return caches.appendingPathComponent("files", isDirectory: true).appendingPathComponent(folder, isDirectory: true).appendingPathComponent(name.isEmpty || name.hasPrefix(".") ? "file" : name)
    }

    private func bytes(at url: URL) -> Int {
        ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.intValue ?? -1
    }

    func state(of file: Message.Attachment) -> State {
        if let done = coming[file.ref] { return .coming(done) }
        let url = place(of: file)
        if bytes(at: url) == file.size { return .here(url) }
        if let why = failed[file.ref] { return .failed(why) }
        return .away
    }

    /// Bring a file; `then` hears where it is once it is whole. A file already on its way isn't asked for twice.
    func bring(_ file: Message.Attachment, then: @escaping (URL) -> Void) {
        guard tasks[file.ref] == nil else { return }
        let url = place(of: file)
        let part = url.appendingPathExtension("part")
        failed[file.ref] = nil
        coming[file.ref] = 0
        say(file)
        tasks[file.ref] = Task { @MainActor in
            do {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                if file.ref.hasPrefix("wfile:") {
                    // What came before stays: only whole pieces were written.
                    var at = max(0, bytes(at: part))
                    if at > file.size { at = 0 }
                    if at == 0 { FileManager.default.createFile(atPath: part.path, contents: nil) }
                    let out = try FileHandle(forWritingTo: part)
                    defer { try? out.close() }
                    try out.seekToEnd()
                    while at < file.size {
                        try Task.checkCancellation()
                        let to = min(at + Self.piece, file.size) - 1
                        guard let answer = try await AppDelegate.node.call("fileRange", [["ref": file.ref, "size": file.size, "from": at, "to": to]]) as? [String: Any],
                              let text = answer["data"] as? String, let data = Data(base64Encoded: text), data.count == to - at + 1
                        else { throw NSError(domain: "WeaveChat", code: 1, userInfo: [NSLocalizedDescriptionKey: "a piece of the file didn't come whole"]) }
                        try out.write(contentsOf: data)
                        at = to + 1
                        coming[file.ref] = Double(at) / Double(max(file.size, 1))
                        say(file)
                    }
                } else {
                    guard let answer = try await AppDelegate.node.call("blob", [file.ref]) as? [String: Any], let text = answer["data"] as? String, let data = Data(base64Encoded: text)
                    else { throw NSError(domain: "WeaveChat", code: 2, userInfo: [NSLocalizedDescriptionKey: "the file didn't come"]) }
                    try data.write(to: part)
                }
                try? FileManager.default.removeItem(at: url)
                try FileManager.default.moveItem(at: part, to: url)
                coming[file.ref] = nil
                tasks[file.ref] = nil
                say(file)
                then(url)
            } catch {
                coming[file.ref] = nil
                tasks[file.ref] = nil
                // Stopped by the person: nothing to say.
                if !(error is CancellationError) { failed[file.ref] = error.localizedDescription }
                say(file)
            }
        }
    }

    /// Stop bringing it; what came stays for the next time.
    func stop(_ file: Message.Attachment) {
        tasks[file.ref]?.cancel()
    }

    private func say(_ file: Message.Attachment) {
        NotificationCenter.default.post(name: Self.changed, object: file.ref)
    }
}
