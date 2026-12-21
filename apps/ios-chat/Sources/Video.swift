import AVFoundation
import AVKit
import UIKit
import WeaveNode

/*
 * Videos. One is a large file like any other attached to a message (wfile:, in sealed chunks: packages/core files.ts),
 * so every Weave plays it. The phone makes it smaller first (720p, H.264 in an .mp4 with its index in front, so that it
 * plays while it comes, and without where it was taken), gives it to its node a piece at a time, and the node hands it
 * to the storage node this phone's places are held at (packages/node holder.ts): a phone in a pocket serves nobody.
 * The message goes out once the video is there. What makes it a video in a list is its type; its name says how long it
 * is ("Video (42 s).mp4"), and its first picture is read from the file itself, of which only the beginning is fetched.
 */

extension Message.Attachment {
    static func videoName(seconds: Int) -> String { "Video (\(seconds) s).mp4" }

    /// A video that plays in its line: a large file of a video type.
    var isVideo: Bool { type.hasPrefix("video/") && ref.hasPrefix("wfile:") }

    /// How long it is, where its name says so (one made by a phone).
    var videoSeconds: Int? {
        guard type.hasPrefix("video/"), name.hasPrefix("Video ("), name.contains(" s)") else { return nil }
        return Int(name.dropFirst("Video (".count).prefix { $0.isNumber })
    }
}

@MainActor
enum Video {
    /// Where the node serves a large file by the range asked for (its local port): what a player plays from.
    static func stream(_ file: Message.Attachment) async -> URL? {
        guard file.ref.hasPrefix("wfile:") else { return nil }
        let parts = file.ref.dropFirst("wfile:".count).split(separator: ".", maxSplits: 1).map(String.init)
        guard parts.count == 2, let base = try? await AppDelegate.node.ask("fileBase") as? String, var address = URLComponents(string: base + parts[0]) else { return nil }
        address.queryItems = [URLQueryItem(name: "k", value: parts[1]), URLQueryItem(name: "s", value: String(file.size)), URLQueryItem(name: "t", value: file.type)]
        return address.url
    }

    private static let posters = NSCache<NSString, UIImage>()
    private static var drawing: [String: Task<UIImage?, Never>] = [:]

    private static func posterPlace(_ file: Message.Attachment) -> URL {
        let name = String(file.ref.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.prefix(48))
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return caches.appendingPathComponent("posters", isDirectory: true).appendingPathComponent(name + ".jpg")
    }

    static func posterIfHere(_ file: Message.Attachment) -> UIImage? {
        if let image = posters.object(forKey: file.ref as NSString) { return image }
        guard let image = UIImage(contentsOfFile: posterPlace(file).path) else { return nil }
        posters.setObject(image, forKey: file.ref as NSString)
        return image
    }

    /// A video's first picture: read from the file's beginning, which is all that is fetched for it, and kept.
    static func poster(_ file: Message.Attachment) async -> UIImage? {
        if let image = posterIfHere(file) { return image }
        if let running = drawing[file.ref] { return await running.value }
        let task = Task<UIImage?, Never> { @MainActor in
            guard let url = await stream(file) else { return nil }
            let pictures = AVAssetImageGenerator(asset: AVURLAsset(url: url))
            pictures.appliesPreferredTrackTransform = true
            pictures.maximumSize = CGSize(width: 720, height: 720)
            let first: CGImage? = await withCheckedContinuation { answer in
                var answered = false
                pictures.generateCGImagesAsynchronously(forTimes: [NSValue(time: .zero)]) { _, image, _, _, _ in
                    if answered { return }
                    answered = true
                    answer.resume(returning: image)
                }
            }
            guard let first else { return nil }
            let image = UIImage(cgImage: first)
            posters.setObject(image, forKey: file.ref as NSString)
            let place = posterPlace(file)
            try? FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? image.jpegData(compressionQuality: 0.8)?.write(to: place)
            return image
        }
        drawing[file.ref] = task
        let image = await task.value
        drawing[file.ref] = nil
        return image
    }

    /// Play it over the chat, from the node as it comes: iOS's own player, with its ways to move in it.
    static func play(_ file: Message.Attachment, from screen: UIViewController) {
        Task { @MainActor in
            guard let url = await stream(file) else { return }
            // A video has its sound, whatever the phone's switch says.
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            try? AVAudioSession.sharedInstance().setActive(true)
            let player = AVPlayerViewController()
            player.player = AVPlayer(url: url)
            screen.present(player, animated: true) { player.player?.play() }
        }
    }
}

/// A video in a message's line: its first picture, how long and how large it is, and a tap that plays it.
final class VideoRow: UIControl {
    private let picture = UIImageView()
    private let glyph = UIImageView(image: UIImage(systemName: "play.circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 46, weight: .regular)))
    private let about = UILabel()
    private(set) var file: Message.Attachment?

    override init(frame: CGRect) {
        super.init(frame: frame)
        layer.cornerRadius = 16
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = Theme.hairline.cgColor
        clipsToBounds = true
        backgroundColor = UIColor(white: 0.12, alpha: 1)
        picture.contentMode = .scaleAspectFill
        picture.clipsToBounds = true
        glyph.tintColor = UIColor(white: 1, alpha: 0.92)
        glyph.layer.shadowColor = UIColor.black.cgColor
        glyph.layer.shadowOpacity = 0.35
        glyph.layer.shadowRadius = 6
        glyph.layer.shadowOffset = .zero
        about.font = Theme.font(12, .semibold, rounded: true, like: .caption1)
        about.textColor = .white
        about.layer.shadowColor = UIColor.black.cgColor
        about.layer.shadowOpacity = 0.6
        about.layer.shadowRadius = 3
        about.layer.shadowOffset = .zero
        for part in [picture, glyph, about] {
            part.isUserInteractionEnabled = false
            part.translatesAutoresizingMaskIntoConstraints = false
            addSubview(part)
        }
        // Just under required: a hidden one takes no room in its stack.
        let size = [widthAnchor.constraint(equalToConstant: 240), heightAnchor.constraint(equalToConstant: 180)]
        size.forEach { $0.priority = UILayoutPriority(999) }
        NSLayoutConstraint.activate(size + [
            picture.topAnchor.constraint(equalTo: topAnchor),
            picture.bottomAnchor.constraint(equalTo: bottomAnchor),
            picture.leadingAnchor.constraint(equalTo: leadingAnchor),
            picture.trailingAnchor.constraint(equalTo: trailingAnchor),
            glyph.centerXAnchor.constraint(equalTo: centerXAnchor),
            glyph.centerYAnchor.constraint(equalTo: centerYAnchor),
            about.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            about.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .button
        accessibilityIdentifier = "video-play"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(_ file: Message.Attachment?) {
        let same = file?.ref == self.file?.ref
        self.file = file
        isHidden = file == nil
        guard let file else {
            picture.image = nil
            return
        }
        let size = ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)
        about.text = file.videoSeconds.map { "\(Voice.clock($0)) · \(size)" } ?? size
        accessibilityLabel = "Video" + (file.videoSeconds.map { " \(Voice.clock($0))" } ?? "")
        if same, picture.image != nil { return }
        picture.image = Video.posterIfHere(file)
        accessibilityValue = picture.image == nil ? "no picture yet" : "with its picture"
        guard picture.image == nil else { return }
        Task { @MainActor in
            let image = await Video.poster(file)
            guard self.file?.ref == file.ref, let image else { return }
            self.picture.image = image
            self.accessibilityValue = "with its picture"
        }
    }
}

/// Videos on their way out, one a chat at a time: made smaller, given to the node, handed to the storage node, said.
/// They belong to no screen, so one goes on while its chat is left.
@MainActor
final class VideoOutbox {
    static let shared = VideoOutbox()
    /// Said when a chat's video got further, went out or failed; the object is the chat's id.
    static let changed = Notification.Name("VideoOutboxChanged")
    /// A piece given to the node at a time: it takes at most 1 MB, and a piece is base64 on its way.
    private static let piece = 512 * 1024

    struct Sending {
        var step: String
        var done: Double
        var failed: String?
    }

    private var sendings: [String: Sending] = [:]
    private var tasks: [String: Task<Void, Never>] = [:]
    private var exports: [String: AVAssetExportSession] = [:]

    func state(in space: String) -> Sending? { sendings[space] }

    private func set(_ space: String, _ step: String, _ done: Double) {
        sendings[space] = Sending(step: step, done: done, failed: nil)
        NotificationCenter.default.post(name: Self.changed, object: space)
    }

    /// Stop the one on its way, or put away what was said of one that failed.
    func cancel(in space: String) {
        exports[space]?.cancelExport()
        tasks[space]?.cancel()
        if tasks[space] == nil {
            sendings[space] = nil
            NotificationCenter.default.post(name: Self.changed, object: space)
        }
    }

    private func fail(_ text: String) -> NSError { NSError(domain: "WeaveChat", code: 3, userInfo: [NSLocalizedDescriptionKey: text]) }

    /// Send the video at `source` (a copy of ours, removed afterwards) as a message of its own: `saying` is the
    /// message without its file.
    func send(_ source: URL, in space: String, saying: [String: Any]) {
        guard tasks[space] == nil else { return }
        set(space, "Preparing video", 0)
        // iOS gives a little more time when the app is left meanwhile; what is left then goes on with the next visit.
        var more = UIBackgroundTaskIdentifier.invalid
        more = UIApplication.shared.beginBackgroundTask(withName: "video") { UIApplication.shared.endBackgroundTask(more) }
        let made = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
        tasks[space] = Task { @MainActor in
            defer {
                try? FileManager.default.removeItem(at: source)
                try? FileManager.default.removeItem(at: made)
                self.tasks[space] = nil
                self.exports[space] = nil
                UIApplication.shared.endBackgroundTask(more)
                NotificationCenter.default.post(name: Self.changed, object: space)
            }
            do {
                // Smaller, and as every player takes it.
                let asset = AVURLAsset(url: source)
                let seconds = max(1, Int((try await asset.load(.duration)).seconds.rounded()))
                guard let export = AVAssetExportSession(asset: asset, presetName: AVAssetExportPreset1280x720) else { throw self.fail("This video can't be prepared for sending.") }
                export.outputURL = made
                export.outputFileType = .mp4
                export.shouldOptimizeForNetworkUse = true
                export.metadataItemFilter = AVMetadataItemFilter.forSharing()
                self.exports[space] = export
                let watching = Task { @MainActor in
                    while !Task.isCancelled {
                        self.set(space, "Preparing video", Double(export.progress) * 0.3)
                        try? await Task.sleep(nanoseconds: 200_000_000)
                    }
                }
                await export.export()
                watching.cancel()
                self.exports[space] = nil
                try Task.checkCancellation()
                guard export.status == .completed else { throw export.error ?? self.fail("This video couldn't be prepared for sending.") }
                let size = ((try FileManager.default.attributesOfItem(atPath: made.path))[.size] as? NSNumber)?.intValue ?? 0
                guard size > 0 else { throw self.fail("This video couldn't be prepared for sending.") }

                // Where it is kept for the others must have room for it.
                if let room = try await AppDelegate.node.call("fileRoom", [size]) as? [String: Any], room["fits"] as? Bool == false, let used = room["used"] as? Int, let quota = room["quota"] as? Int {
                    let text = { (bytes: Int) in ByteCountFormatter.string(fromByteCount: Int64(max(0, bytes)), countStyle: .file) }
                    throw self.fail("This video takes \(text(size)), and \(text(quota - used)) of \(text(quota)) are free where your chats are kept.")
                }

                // To the node, a piece at a time: it is never whole in memory.
                self.set(space, "Sending video", 0.3)
                guard let begun = try await AppDelegate.node.call("fileBegin", [["size": size, "type": "video/mp4"]]) as? [String: Any], let id = begun["id"] as? String else { throw self.fail("The video couldn't be sent.") }
                let reading = try FileHandle(forReadingFrom: made)
                defer { try? reading.close() }
                var at = 0
                while at < size {
                    try Task.checkCancellation()
                    guard let data = try reading.read(upToCount: Self.piece), !data.isEmpty else { break }
                    _ = try await AppDelegate.node.call("fileAppend", [["id": id, "data": data.base64EncodedString()]])
                    at += data.count
                    self.set(space, "Sending video", 0.3 + 0.2 * Double(at) / Double(size))
                }
                guard let file = try await AppDelegate.node.call("fileEnd", [["id": id, "name": Message.Attachment.videoName(seconds: seconds)]]) as? [String: Any], let ref = file["ref"] as? String else { throw self.fail("The video couldn't be sent.") }

                // On to the storage node, where the others get it from; a node that hands nothing on says so (null).
                let root = String(ref.dropFirst("wfile:".count).prefix { $0 != "." })
                while true {
                    try Task.checkCancellation()
                    guard let sent = try await AppDelegate.node.call("fileSent", [root]) as? [String: Any], let parts = sent["sent"] as? Int, let chunks = sent["chunks"] as? Int else { break }
                    if parts >= chunks + 1 { break }
                    self.set(space, "Sending video", 0.5 + 0.5 * Double(parts) / Double(chunks + 1))
                    try await Task.sleep(nanoseconds: 300_000_000)
                }
                var message = saying
                message["file"] = file
                _ = try await AppDelegate.node.call("say", [message])
                self.sendings[space] = nil
            } catch {
                // Stopped by the person: nothing to say.
                if error is CancellationError || Task.isCancelled || (error as NSError).code == AVError.Code.exportFailed.rawValue && self.exports[space]?.status == .cancelled {
                    self.sendings[space] = nil
                } else {
                    self.sendings[space] = Sending(step: "The video wasn't sent", done: 0, failed: error.localizedDescription)
                }
            }
        }
    }
}

/// A chat's video on its way out, above the line to write in: what is happening, how far it got, and a way to stop it.
final class VideoSendingBar: UIView {
    private let label = UILabel()
    private let bar = UIProgressView(progressViewStyle: .bar)
    private let stop = UIButton(type: .system)
    var onStop: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        label.font = Theme.font(13, .semibold, rounded: true, like: .footnote)
        label.textColor = Theme.soft
        label.lineBreakMode = .byTruncatingTail
        bar.progressTintColor = Theme.coral
        bar.trackTintColor = Theme.hairline
        stop.setImage(UIImage(systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .bold)), for: .normal)
        stop.tintColor = Theme.soft
        stop.accessibilityLabel = "Stop sending the video"
        stop.accessibilityIdentifier = "video-stop"
        stop.addTarget(self, action: #selector(stopped), for: .touchUpInside)
        for part in [label, bar, stop] as [UIView] {
            part.translatesAutoresizingMaskIntoConstraints = false
            addSubview(part)
        }
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 10),
            label.trailingAnchor.constraint(equalTo: stop.leadingAnchor, constant: -8),
            stop.trailingAnchor.constraint(equalTo: trailingAnchor),
            stop.centerYAnchor.constraint(equalTo: label.centerYAnchor),
            stop.widthAnchor.constraint(equalToConstant: 32),
            stop.heightAnchor.constraint(equalToConstant: 32),
            bar.leadingAnchor.constraint(equalTo: leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: stop.leadingAnchor, constant: -8),
            bar.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 6),
        ])
        isAccessibilityElement = false
        label.accessibilityIdentifier = "video-sending"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    @objc private func stopped() { onStop?() }

    func show(_ sending: VideoOutbox.Sending) {
        label.text = sending.failed.map { "\(sending.step): \($0)" } ?? "\(sending.step) · \(Int(sending.done * 100)) %"
        label.textColor = sending.failed == nil ? Theme.soft : Theme.coral
        label.numberOfLines = sending.failed == nil ? 1 : 3
        bar.isHidden = sending.failed != nil
        bar.progress = Float(sending.done)
    }
}
