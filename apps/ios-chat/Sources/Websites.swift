import UIKit
import WebKit
import WeaveNode

/*
 * Websites of a project: what one of its members serves from their own device (a game, a tool, a stage) to the others,
 * with no server between. The phone's node visits one itself (`visitWebsite`): it connects to the host and opens a
 * port on this phone that leads there, and the page is shown from that port, in a web view of the app. While the
 * person is on it, they are in its room: who else is there, and what is said there (`websiteChat`). Leaving the screen
 * leaves the website.
 */

/// A website, as the node lists it (`websites`).
struct Website: Decodable {
    struct Person: Decodable {
        let did: String
        let name: String?
    }

    let id: String
    let name: String
    let host: Person
    let open: Bool
    let mayJoin: Bool
    let joined: Bool
    let connected: Bool
    /// Served from this device: nothing to visit.
    let mine: Bool
    let peers: [Person]
    /// What to open, once the way there stands.
    let url: String?

    var about: String {
        let by = "by \(host.name ?? String(host.did.suffix(8)))"
        if !mayJoin { return "\(by) · not for you" }
        return peers.isEmpty ? by : "\(by) · \(peers.count) there"
    }
}

/// A website, visited: its page, who is there, and its chat a tap away.
final class WebsiteViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private let space: Space
    private var site: Website
    private let web: WKWebView
    private let waiting = UIStackView()
    private let said = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private var polling: Task<Void, Never>?
    /// The page's own address on this phone: what stays in this view; anything else opens outside.
    private var home: URL?
    /// The name didn't lead to this phone: its number is tried once.
    private var triedNumber = false

    init(space: Space, site: Website) {
        self.space = space
        self.site = site
        let configuration = WKWebViewConfiguration()
        // Someone else's page: nothing of it stays on this phone after the visit.
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        web = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
        title = site.name
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.ground
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        let talk = UIBarButtonItem(image: UIImage(systemName: "bubble.left.and.bubble.right"), style: .plain, target: self, action: #selector(chat))
        talk.accessibilityLabel = "Website chat"
        talk.tintColor = Theme.ink
        navigationItem.rightBarButtonItem = talk
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isHidden = true
        web.accessibilityIdentifier = "website"
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        said.font = Theme.font(16, .regular, like: .callout)
        said.textColor = Theme.soft
        said.textAlignment = .center
        said.numberOfLines = 0
        said.accessibilityIdentifier = "website-state"
        said.text = "Connecting to \(site.host.name ?? "its host")…"
        spinner.startAnimating()
        waiting.axis = .vertical
        waiting.alignment = .center
        waiting.spacing = 12
        waiting.addArrangedSubview(spinner)
        waiting.addArrangedSubview(said)
        waiting.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(waiting)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            waiting.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -30),
            waiting.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 40),
            waiting.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -40),
        ])
        visit()
    }

    private func fail(_ text: String) {
        spinner.stopAnimating()
        said.text = text
        waiting.isHidden = false
        web.isHidden = true
    }

    /// The node goes there; the page opens once the way stands (the host has to take the visitor in first).
    private func visit() {
        polling = Task { @MainActor in
            do {
                var now: Website = try await AppDelegate.node.call("visitWebsite", [self.site.id])
                let began = Date()
                while now.url == nil {
                    try Task.checkCancellation()
                    if Date().timeIntervalSince(began) > 60 {
                        self.fail("\(self.site.host.name ?? "Its host") isn't reached right now. A website is there while the device that serves it is on.")
                        return
                    }
                    try await Task.sleep(nanoseconds: 500_000_000)
                    let all: [Website] = try await AppDelegate.node.call("websites", [self.space.id])
                    guard let found = all.first(where: { $0.id == self.site.id }), found.open else {
                        self.fail("This website was closed.")
                        return
                    }
                    now = found
                }
                self.site = now
                guard let text = now.url, let url = URL(string: text) else { return }
                self.home = url
                self.web.load(URLRequest(url: url))
            } catch is CancellationError {
            } catch {
                self.fail(error.localizedDescription)
            }
        }
    }

    /// Gone back: the website is left, and its way closed.
    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        guard isMovingFromParent else { return }
        polling?.cancel()
        web.stopLoading()
        let id = site.id
        Task { _ = try? await AppDelegate.node.call("leaveWebsite", [id]) }
    }

    @objc private func chat() {
        let talk = UINavigationController(rootViewController: WebsiteChatViewController(site: site))
        if let sheet = talk.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.prefersGrabberVisible = true
        }
        present(talk, animated: true)
    }

    // MARK: - The page

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        waiting.isHidden = true
        web.isHidden = false
    }

    private func failed(_ error: Error) {
        let problem = error as NSError
        // The page's name (<site>.weave.localhost) is this phone's own; where it isn't known as that, its number is.
        if !triedNumber, problem.domain == NSURLErrorDomain, [NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorCannotConnectToHost, NSURLErrorAppTransportSecurityRequiresSecureConnection].contains(problem.code), let home, var parts = URLComponents(url: home, resolvingAgainstBaseURL: false) {
            triedNumber = true
            parts.host = "127.0.0.1"
            if let url = parts.url {
                self.home = url
                web.load(URLRequest(url: url))
                return
            }
        }
        if problem.code == NSURLErrorCancelled { return }
        fail("The page didn't open: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

    /// The website's own pages stay here; a link that leads elsewhere opens as any link does.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let home else { return decisionHandler(.cancel) }
        let same = url.port == home.port && (url.host == home.host || url.host == "127.0.0.1" || (url.host ?? "").hasSuffix(".localhost"))
        if same || url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return decisionHandler(.allow) }
        if action.targetFrame?.isMainFrame != false, action.navigationType == .linkActivated, url.scheme == "https" || url.scheme == "http" { Links.open(url.absoluteString, from: self) }
        decisionHandler(.cancel)
    }

    /// A page that opens a window gets none: its address opens as a link.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme == "https" || url.scheme == "http" { Links.open(url.absoluteString, from: self) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let say = UIAlertController(title: site.name, message: message, preferredStyle: .alert)
        say.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(say, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let ask = UIAlertController(title: site.name, message: message, preferredStyle: .alert)
        ask.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        ask.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(ask, animated: true)
    }
}

/// What is said on a website, among those who are on it now: nothing of it is kept.
final class WebsiteChatViewController: UIViewController, UITableViewDataSource, UITextFieldDelegate {
    private struct Line: Decodable {
        let id: String
        let by: Website.Person
        let text: String
        let mine: Bool
    }

    private let site: Website
    private var lines: [Line] = []
    private let table = UITableView(frame: .zero, style: .plain)
    private let field = UITextField()
    private var polling: Task<Void, Never>?

    init(site: Website) {
        self.site = site
        super.init(nibName: nil, bundle: nil)
        title = "On \(site.name)"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.ground
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(close))
        table.dataSource = self
        table.separatorStyle = .none
        table.backgroundColor = .clear
        table.allowsSelection = false
        table.register(UITableViewCell.self, forCellReuseIdentifier: "line")
        table.keyboardDismissMode = .interactive
        field.placeholder = "Say something to who is here"
        field.font = Theme.font(16, .regular)
        field.backgroundColor = Theme.surface
        field.layer.cornerRadius = 21
        field.layer.cornerCurve = .continuous
        field.layer.borderWidth = 1
        field.layer.borderColor = Theme.hairline.cgColor
        field.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 16, height: 1))
        field.leftViewMode = .always
        field.returnKeyType = .send
        field.delegate = self
        field.accessibilityIdentifier = "website-message"
        for part in [table, field] as [UIView] {
            part.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(part)
        }
        NSLayoutConstraint.activate([
            table.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            table.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            table.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            table.bottomAnchor.constraint(equalTo: field.topAnchor, constant: -8),
            field.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 14),
            field.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -14),
            field.heightAnchor.constraint(equalToConstant: 42),
            field.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -8),
        ])
        // What is said there comes with no event of its own: asked for while this is open.
        polling = Task { @MainActor in
            while !Task.isCancelled {
                if let now: [Line] = try? await AppDelegate.node.call("websiteChat", [self.site.id]), now.count != self.lines.count {
                    self.lines = now
                    self.table.reloadData()
                    if !now.isEmpty { self.table.scrollToRow(at: IndexPath(row: now.count - 1, section: 0), at: .bottom, animated: true) }
                }
                self.table.backgroundView = self.lines.isEmpty ? Self.empty() : nil
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    private static func empty() -> UIView {
        let label = UILabel()
        label.text = "Nothing said yet.\nWhat is said here goes to who is on the website now."
        label.font = Theme.font(15, .regular, like: .callout)
        label.textColor = Theme.faint
        label.textAlignment = .center
        label.numberOfLines = 0
        return label
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        polling?.cancel()
    }

    @objc private func close() { dismiss(animated: true) }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        let text = (textField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return false }
        textField.text = ""
        Task { @MainActor in
            do {
                _ = try await AppDelegate.node.call("sayOnWebsite", [["room": self.site.id, "text": text]])
            } catch {
                textField.text = text
                self.navigationItem.prompt = error.localizedDescription
            }
        }
        return false
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { lines.count }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "line", for: indexPath)
        let line = lines[indexPath.row]
        let said = NSMutableAttributedString(string: (line.by.name ?? String(line.by.did.suffix(8))) + "  ", attributes: [.font: Theme.font(16, .bold, rounded: true), .foregroundColor: Theme.name(line.by.did)])
        said.append(NSAttributedString(string: line.text, attributes: [.font: Theme.font(16, .regular), .foregroundColor: Theme.ink]))
        var look = UIListContentConfiguration.cell()
        look.attributedText = said
        cell.contentConfiguration = look
        cell.backgroundColor = .clear
        return cell
    }
}
