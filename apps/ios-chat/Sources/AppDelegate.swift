import UIKit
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
            try node.start(network: bootstrap.map { WeaveNode.Network(bootstrap: $0) })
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
