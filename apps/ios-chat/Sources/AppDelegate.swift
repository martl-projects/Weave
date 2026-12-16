import UIKit
import UserNotifications
import WeaveNode

/// Weave Chat: the person's groups and chats, native, on a node of the app's own (WeaveNode). The app is one more of
/// the person's devices: it comes to their account with a code from their computer or their 24 words.
@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    /// The app's one node.
    static let node = WeaveNode()
    /// Where the node's components run (mini apps, lenses, unread marks): a web view nobody sees.
    private var components: ComponentHost?
    /// Everyone's avatar, as pictures (drawn in a web view nobody sees, too).
    static let avatars = AvatarRenderer(node: node)

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let node = AppDelegate.node
        // What the node says of itself, where a phone's log is read.
        Log.begin()
        node.onLog = { level, text in Log.say("node [\(level)] \(text)") }
        let window = UIWindow(frame: UIScreen.main.bounds)
        Theme.apply(to: window)
        window.rootViewController = UINavigationController(rootViewController: OpeningViewController())
        window.makeKeyAndVisible()
        self.window = window
        let components = ComponentHost(node: node)
        window.addSubview(components.view)
        self.components = components
        window.addSubview(AppDelegate.avatars.view)
        do {
            // A check's own network instead of the public one (the simulator check, test/simulator.test.ts): only a
            // launch from Xcode or simctl can say this.
            let bootstrap = ProcessInfo.processInfo.environment["WEAVE_BOOTSTRAP"]?.split(separator: ",").map(String.init)
            // The folder shared with the notification extension: the node keeps the push keys there, nothing else.
            let shared = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: AppDelegate.group)
            if shared == nil { Log.say("chat: no shared folder (\(AppDelegate.group)): pushes can't be opened while the app is closed") }
            let storage = ProcessInfo.processInfo.environment["WEAVE_STORAGE"]
            try node.start(network: bootstrap != nil || storage != nil ? WeaveNode.Network(bootstrap: bootstrap ?? [], storage: storage) : nil, shared: shared)
            UNUserNotificationCenter.current().delegate = self
        } catch {
            show(StartViewController(problem: error.localizedDescription))
            return true
        }
        Task { @MainActor in
            do {
                let state = try await node.state()
                self.show(state.hasAccount ? ChatsViewController() : StartViewController())
            } catch {
                self.show(StartViewController(problem: error.localizedDescription))
            }
        }
        return true
    }

    /// The screen under everything: the chats with an account, the start without one.
    func show(_ root: UIViewController) {
        window?.rootViewController = UINavigationController(rootViewController: root)
        guard root is ChatsViewController else { return }
        // With an account there is something to be told of: asked once, then Apple's token goes to the node.
        askForPushes()
        if let waiting = opening {
            opening = nil
            open(waiting)
        }
    }

    // MARK: - Notifications

    /// The app group the notification extension reads the push keys from (WeaveChat.entitlements).
    static let group = "group.app.weave.chat"
    /// Where a tapped notification leads, kept until the chats are there (a tap may start the app).
    private var opening: [String: Any]?

    /// The person's yes to notifications (iOS asks once), then the app's registration at Apple.
    private func askForPushes() {
        // Not in a check (UITests): iOS's question would stand over the screens it looks at, and a simulator gets no
        // token from Apple. A check of the pushes says one of its own.
        let said = ProcessInfo.processInfo.environment
        if let token = said["WEAVE_PUSH_TOKEN"], !token.isEmpty {
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                Log.say("chat [pushes] a check's token, \(granted ? "allowed" : "not allowed")")
                DispatchQueue.main.async { AppDelegate.node.push(token: Data(token.utf8), sandbox: true) }
            }
            return
        }
        guard said["WEAVE_CHECK"] == nil else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            Log.say("chat [pushes] \(granted ? "allowed" : "not allowed")\(error.map { ": \($0.localizedDescription)" } ?? "")")
            DispatchQueue.main.async {
                if granted { UIApplication.shared.registerForRemoteNotifications() } else { AppDelegate.node.push(token: nil, sandbox: AppDelegate.sandbox) }
            }
        }
    }

    /// A build from Xcode talks to Apple's sandbox; one from the store to the real thing.
    private static var sandbox: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Log.say("chat [pushes] Apple gave a token (\(deviceToken.count) bytes\(AppDelegate.sandbox ? ", sandbox" : ""))")
        AppDelegate.node.push(token: deviceToken, sandbox: AppDelegate.sandbox)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // A simulator, a build signed without the push entitlement, or Apple not reached: the app works on, and what
        // was given out for the token before stays.
        Log.say("chat [pushes] no token from Apple: \(error.localizedDescription)")
    }

    /// The chat a notification is about (its `open`, as the sender's node wrote it): shown over the list.
    private func open(_ where: [String: Any]) {
        guard let id = (`where`["space"] as? [String: Any])?["id"] as? String else { return }
        guard let navigation = window?.rootViewController as? UINavigationController, navigation.viewControllers.first is ChatsViewController else {
            opening = `where`
            return
        }
        Task { @MainActor in
            let node = AppDelegate.node
            var next: UIViewController?
            if let spaces: [Space] = try? await node.call("spaces"), let space = spaces.first(where: { $0.id == id }) {
                next = ChatViewController(space: space, title: space.name, direct: false)
            } else if let directs: [Direct] = try? await node.call("chats"), let direct = directs.first(where: { $0.space.id == id }) {
                next = ChatViewController(space: direct.space, title: direct.peer.name ?? String(direct.peer.did.suffix(8)), direct: true)
            }
            guard let next else { return Log.say("chat [pushes] the place of a notification isn't here") }
            navigation.dismiss(animated: false)
            navigation.popToRootViewController(animated: false)
            navigation.pushViewController(next, animated: true)
        }
    }

    /// What was told of a place goes from the notification centre once the person has it open.
    static func clearNotifications(of space: String) {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let read = delivered.filter { $0.request.content.threadIdentifier == space }.map(\.request.identifier)
            if !read.isEmpty { center.removeDeliveredNotifications(withIdentifiers: read) }
        }
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        Log.say("chat: to the background")
        AppDelegate.node.suspend()
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        Log.say("chat: to the front again")
        AppDelegate.node.resume()
    }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
    /// A push while the app is in front: nothing is shown, the chat itself moves.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([])
    }

    /// A notification was tapped: to its chat.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if let place = response.notification.request.content.userInfo["open"] as? [String: Any] { open(place) }
        completionHandler()
    }
}

/// While the account opens (a big one takes a few seconds).
final class OpeningViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.ground
        let spinner = UIActivityIndicatorView(style: .large)
        spinner.color = Theme.coral
        spinner.startAnimating()
        spinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(spinner)
        NSLayoutConstraint.activate([spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor), spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor)])
    }
}

/// What the app and its node say, to the system's log and to a file of the app's own (Library/Caches/weave-chat.log):
/// a phone's console ends when the app leaves the screen, and what happens after is what one wants to read.
enum Log {
    private static let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("weave-chat.log")
    private static let queue = DispatchQueue(label: "app.weave.chat.log")
    private static let stamp: DateFormatter = {
        let format = DateFormatter()
        format.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        return format
    }()

    /// A new run: the file starts again once it is large.
    static func begin() {
        queue.async {
            let size = ((try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? NSNumber)?.intValue ?? 0
            if size > 512 * 1024 || size == 0 { FileManager.default.createFile(atPath: file.path, contents: nil) }
        }
        say("chat: started")
    }

    static func say(_ text: String) {
        NSLog("weave %@", text)
        let line = "\(stamp.string(from: Date())) \(text)\n"
        queue.async {
            guard let out = try? FileHandle(forWritingTo: file) else { return }
            defer { try? out.close() }
            _ = try? out.seekToEnd()
            try? out.write(contentsOf: Data(line.utf8))
        }
    }
}
