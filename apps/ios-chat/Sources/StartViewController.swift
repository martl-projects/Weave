import AVFoundation
import UIKit
import WeaveNode

/// Without an account: bring the person's Weave account here, with the code a computer shows (Keys & devices,
/// Browsers, Link a browser), that link pasted, or the 24 words.
final class StartViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let problem: String?
    private let text = UITextView()
    private let status = UILabel()
    private let progress = UIProgressView(progressViewStyle: .default)
    private let scanButton = Theme.primaryButton("Scan the code", symbol: "qrcode.viewfinder")
    private let pasteButton = Theme.quietButton("Paste a link or recovery words")
    private let goButton = Theme.primaryButton("Bring my account here")
    private let typed = UIStackView()
    private let working = UIStackView()
    private var capture: AVCaptureSession?
    private var preview: AVCaptureVideoPreviewLayer?

    init(problem: String? = nil) {
        self.problem = problem
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.ground
        navigationController?.setNavigationBarHidden(true, animated: false)

        let mark = BrandMark()
        mark.translatesAutoresizingMaskIntoConstraints = false
        mark.widthAnchor.constraint(equalToConstant: 76).isActive = true
        mark.heightAnchor.constraint(equalToConstant: 76).isActive = true
        let markRow = UIStackView(arrangedSubviews: [mark, UIView()])

        let title = UILabel()
        title.text = "Weave Chat"
        title.font = Theme.font(38, .heavy, rounded: true, like: .largeTitle)
        title.textColor = Theme.ink
        let lead = UILabel()
        lead.numberOfLines = 0
        lead.text = "Your groups and friends, on a node of your own. Nothing in between."
        lead.font = Theme.font(18, .regular, like: .title3)
        lead.textColor = Theme.soft

        // How the account comes: two steps, on a card.
        let steps = UIStackView(arrangedSubviews: [
            Self.step(1, "On your computer, open Keys & devices → Browsers → Link a browser."),
            Self.step(2, "Scan the code it shows. Your account comes to this phone."),
        ])
        steps.axis = .vertical
        steps.spacing = 14
        steps.isLayoutMarginsRelativeArrangement = true
        steps.layoutMargins = UIEdgeInsets(top: 18, left: 18, bottom: 18, right: 18)
        steps.backgroundColor = Theme.surface
        steps.layer.cornerRadius = 22
        steps.layer.cornerCurve = .continuous
        steps.layer.borderWidth = 1
        steps.layer.borderColor = Theme.hairline.cgColor

        scanButton.addTarget(self, action: #selector(scan), for: .touchUpInside)
        pasteButton.addTarget(self, action: #selector(showTyping), for: .touchUpInside)

        text.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        text.textColor = Theme.ink
        text.backgroundColor = Theme.surface
        text.layer.borderColor = Theme.hairline.cgColor
        text.layer.borderWidth = 1
        text.layer.cornerRadius = 16
        text.layer.cornerCurve = .continuous
        text.textContainerInset = UIEdgeInsets(top: 12, left: 10, bottom: 12, right: 10)
        text.autocapitalizationType = .none
        text.autocorrectionType = .no
        text.heightAnchor.constraint(equalToConstant: 104).isActive = true
        goButton.addTarget(self, action: #selector(go), for: .touchUpInside)
        typed.axis = .vertical
        typed.spacing = 12
        typed.addArrangedSubview(text)
        typed.addArrangedSubview(goButton)
        typed.isHidden = true

        // While the account comes: how far it is.
        progress.progressTintColor = Theme.coral
        progress.trackTintColor = Theme.raised
        status.numberOfLines = 0
        status.font = Theme.font(15, .regular, like: .subheadline)
        status.textColor = Theme.soft
        status.text = problem
        working.axis = .vertical
        working.spacing = 12
        working.addArrangedSubview(progress)
        working.addArrangedSubview(status)
        progress.isHidden = true

        let stack = UIStackView(arrangedSubviews: [markRow, title, lead, steps, scanButton, pasteButton, typed, working])
        stack.axis = .vertical
        stack.spacing = 16
        stack.setCustomSpacing(22, after: markRow)
        stack.setCustomSpacing(6, after: title)
        stack.setCustomSpacing(28, after: lead)
        stack.setCustomSpacing(22, after: steps)
        stack.setCustomSpacing(4, after: scanButton)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        view.addSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 36),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
            stack.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -24),
        ])

        AppDelegate.node.onRestoring = { [weak self] said in self?.restoring(said) }
    }

    /// A step of the way: its number on one of the logo's colours, and what to do.
    private static func step(_ number: Int, _ what: String) -> UIView {
        let badge = UILabel()
        badge.text = String(number)
        badge.textAlignment = .center
        badge.font = Theme.font(14, .bold, rounded: true, like: .footnote)
        badge.textColor = Theme.onColour
        badge.backgroundColor = number == 1 ? Theme.yellow : Theme.mint
        badge.layer.cornerRadius = 13
        badge.clipsToBounds = true
        badge.translatesAutoresizingMaskIntoConstraints = false
        badge.widthAnchor.constraint(equalToConstant: 26).isActive = true
        badge.heightAnchor.constraint(equalToConstant: 26).isActive = true
        let label = UILabel()
        label.numberOfLines = 0
        label.text = what
        label.font = Theme.font(16, .regular, like: .callout)
        label.textColor = Theme.ink
        let row = UIStackView(arrangedSubviews: [badge, label])
        row.spacing = 12
        row.alignment = .top
        return row
    }

    @objc private func showTyping() {
        typed.isHidden = false
        pasteButton.isHidden = true
        text.becomeFirstResponder()
    }

    @objc private func go() {
        bring(text.text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private func bring(_ given: String) {
        guard !given.isEmpty else { return }
        // The code under Phones pairs the companion app with a computer's node: it brings no account.
        if given.hasPrefix("weave:phone:") {
            status.text = "That is the code for pairing a phone, under Phones. This app needs the other one: on your computer, Keys & devices → Browsers → Link a browser."
            return
        }
        busy(true)
        status.text = "Looking for your account…"
        Task { @MainActor in
            do {
                try await AppDelegate.node.restore(given)
                (UIApplication.shared.delegate as? AppDelegate)?.show(ChatsViewController())
            } catch {
                self.busy(false)
                self.status.text = error.localizedDescription
            }
        }
    }

    private func busy(_ on: Bool) {
        view.endEditing(true)
        scanButton.isEnabled = !on
        goButton.isEnabled = !on
        text.isEditable = !on
        progress.isHidden = !on
        if !on { progress.progress = 0 }
    }

    /// How far it is: fetching the account's handover, then taking it, so much of so much.
    private func restoring(_ said: WeaveNode.Restoring) {
        if said.stage == "take", let done = said.done, let total = said.total, total > 0 {
            progress.setProgress(Float(done) / Float(total), animated: true)
            status.text = "Taking your account in: \(done) of \(total) events. Keep the app open."
        } else {
            status.text = "Fetching your account from the storage node…"
        }
    }

    // MARK: - The camera

    @objc private func scan() {
        AVCaptureDevice.requestAccess(for: .video) { granted in
            DispatchQueue.main.async {
                guard granted else {
                    self.status.text = "Weave Chat may not use the camera: allow it in Settings, or paste the link."
                    return
                }
                self.startScanning()
            }
        }
    }

    private func startScanning() {
        guard capture == nil, let camera = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: camera) else {
            status.text = "This device has no camera to scan with: paste the link."
            return
        }
        let session = AVCaptureSession()
        let output = AVCaptureMetadataOutput()
        guard session.canAddInput(input), session.canAddOutput(output) else { return }
        session.addInput(input)
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        capture = session
        preview = layer
        navigationController?.setNavigationBarHidden(false, animated: true)
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(stopScanning))
        DispatchQueue.global(qos: .userInitiated).async { session.startRunning() }
    }

    @objc private func stopScanning() {
        capture?.stopRunning()
        capture = nil
        preview?.removeFromSuperlayer()
        preview = nil
        navigationItem.rightBarButtonItem = nil
        navigationController?.setNavigationBarHidden(true, animated: true)
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let code = (metadataObjects.first as? AVMetadataMachineReadableCodeObject)?.stringValue else { return }
        stopScanning()
        text.text = code
        bring(code)
    }
}
