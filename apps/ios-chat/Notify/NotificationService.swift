import Foundation
import UserNotifications

/// (As apps/mobile's Notify, with this app's group: an extension is a program of its own and shares no code with it.)
/// The app's notification extension (docs/web-push.md, stage 5): iOS runs it for each push while the app is closed.
/// Apple's alert says only "New message". What the sender wrote comes sealed next to it (`sealed`), to the push key of
/// the address it was sent to (`to`); the worker keeps that key in the folder the app shares with this extension.
/// A notice that opens puts its title and text in place. One that doesn't (an address taken back, a newer kind of
/// box) leaves Apple's line as it is: iOS shows every push it was handed.
class NotificationService: UNNotificationServiceExtension {
    static let group = "group.app.weave.chat"

    private var handler: ((UNNotificationContent) -> Void)?
    private var content: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        handler = contentHandler
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else { return contentHandler(request.content) }
        self.content = content
        if let notice = NotificationService.notice(in: request.content.userInfo) {
            if let title = notice["title"] as? String, !title.isEmpty { content.title = title }
            content.body = notice["text"] as? String ?? ""
            // Several messages in one chat stay together.
            if let tag = notice["tag"] as? String { content.threadIdentifier = tag }
            // Where a tap leads, for the app.
            if let open = notice["open"] { content.userInfo["open"] = open }
        }
        contentHandler(content)
    }

    override func serviceExtensionTimeWillExpire() {
        if let handler, let content { handler(content) }
    }

    /// The notice a push carries, opened with the key of the address it came to.
    /// `folder`: where push.json is, said only by the check that runs this on a Mac (test/push.test.ts).
    static func notice(in info: [AnyHashable: Any], folder: URL? = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)) -> [String: Any]? {
        guard let to = info["to"] as? String,
              let sealed = info["sealed"] as? [String: Any],
              // X25519 alone: a box that says it is of a newer kind isn't opened as this one.
              sealed["v"] == nil, sealed["kct"] == nil,
              let epk = (sealed["epk"] as? String).flatMap(Box.base64url),
              let nonce = (sealed["nonce"] as? String).flatMap(Box.base64url),
              let ct = (sealed["ct"] as? String).flatMap(Box.base64url),
              let folder,
              let file = try? Data(contentsOf: folder.appendingPathComponent("push.json")),
              let kept = try? JSONSerialization.jsonObject(with: file) as? [String: Any],
              let key = (kept["keys"] as? [String: Any])?[to] as? [String: Any],
              let secret = (key["x"] as? String).flatMap(Box.base64url),
              let publicKey = (key["xp"] as? String).flatMap(Box.base64url),
              let plain = Box.open(secret: secret, publicKey: publicKey, epk: epk, nonce: nonce, ct: ct)
        else { return nil }
        return try? JSONSerialization.jsonObject(with: plain) as? [String: Any]
    }
}
