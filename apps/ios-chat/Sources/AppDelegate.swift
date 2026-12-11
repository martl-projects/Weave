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
        node.onLog = { level, text in NSLog("weave node [%@] %@", level, text) }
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

    func applicationDidEnterBackground(_ application: UIApplication) { AppDelegate.node.suspend() }
    func applicationWillEnterForeground(_ application: UIApplication) { AppDelegate.node.resume() }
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
