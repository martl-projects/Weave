import AVFoundation
import UIKit
import WeaveNode

/*
 * Voice messages. One is a sound file like any other attached to a message (AAC in an .m4a, small enough to go whole), so
 * every Weave plays it, older ones too. What makes it a voice message is its name, which says how long it is ("Voice
 * message (12 s).m4a"; voiceSeconds in packages/core/src/blobs.ts reads the same): there is no field of its own, and its
 * waveform is drawn from the sound once it is here.
 */

extension Message.Attachment {
    static func voiceName(seconds: Int) -> String { "Voice message (\(seconds) s).m4a" }

    /// How long it is, if it is a voice message.
    var voiceSeconds: Int? {
        guard type.hasPrefix("audio/"), name.hasPrefix("Voice message ("), name.contains(" s)") else { return nil }
        return Int(name.dropFirst("Voice message (".count).prefix { $0.isNumber })
    }

    /// What it is in a word, where a message is one line.
    var brief: String {
        if let seconds = voiceSeconds { return "🎤 Voice message \(Voice.clock(seconds))" }
        if type.hasPrefix("video/") { return "🎬 Video" + (videoSeconds.map { " \(Voice.clock($0))" } ?? "") }
        return type.hasPrefix("image/") ? "Photo" : name
    }
}

enum Voice {
    /// 0:07, 2:31
    static func clock(_ seconds: Int) -> String { String(format: "%d:%02d", seconds / 60, seconds % 60) }

    /// Speech, small: about 4 KB a second.
    static let format: [String: Any] = [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 24_000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000]
    /// The longest one: well within what goes whole (2 MB).
    static let longest: TimeInterval = 5 * 60
}

// MARK: - Recording

/// One recording at a time, to a file of its own. It stops by itself at its longest, when a call comes in and when the
/// app leaves the screen: what was said until then stays, to send or to throw away.
@MainActor
final class VoiceRecorder: NSObject {
    /// How long it is now, and how loud it was just then (0 to 1).
    var onTick: ((TimeInterval, CGFloat) -> Void)?
    /// It stopped without having been asked to.
    var onStopped: (() -> Void)?

    private(set) var seconds: TimeInterval = 0
    private(set) var recording = false
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).m4a")
    private var recorder: AVAudioRecorder?
    private var timer: Timer?
    private var began = Date()
    private var watching: [NSObjectProtocol] = []

    func start() throws {
        VoicePlayer.shared.stop()
        if !Self.inCheck {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
            try session.setActive(true)
            let recorder = try AVAudioRecorder(url: url, settings: Voice.format)
            recorder.isMeteringEnabled = true
            guard recorder.record() else { throw NSError(domain: "WeaveChat", code: 3, userInfo: [NSLocalizedDescriptionKey: "The microphone can't be used just now."]) }
            self.recorder = recorder
        }
        began = Date()
        recording = true
        // Said on any thread: heard on the main one.
        watching = [AVAudioSession.interruptionNotification, UIApplication.didEnterBackgroundNotification].map {
            NotificationCenter.default.addObserver(forName: $0, object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.halted() } }
        }
        let timer = Timer(timeInterval: 0.06, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
        // Goes on while a finger scrolls.
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func tick() {
        guard recording else { return }
        var loud: CGFloat = 0.5 + 0.4 * CGFloat(sin(Date().timeIntervalSince(began) * 9))
        if let recorder {
            guard recorder.isRecording else { return halted() }
            seconds = recorder.currentTime
            recorder.updateMeters()
            // From a whisper (-50 dB) to loud (0 dB).
            loud = CGFloat(max(0, min(1, (recorder.averagePower(forChannel: 0) + 50) / 50)))
        } else {
            seconds = Date().timeIntervalSince(began)
        }
        onTick?(seconds, loud)
        if seconds >= Voice.longest { halted() }
    }

    private func halted() {
        guard recording else { return }
        stop()
        onStopped?()
    }

    /// Stop; the file is whole then.
    func stop() {
        guard recording else { return }
        recording = false
        timer?.invalidate()
        watching.forEach(NotificationCenter.default.removeObserver)
        watching = []
        if let recorder {
            // Before it stops: a stopped one says 0.
            if recorder.isRecording { seconds = recorder.currentTime }
            recorder.stop()
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } else {
            seconds = Date().timeIntervalSince(began)
            Self.hum(to: url, for: seconds)
        }
    }

    func discard() {
        stop()
        try? FileManager.default.removeItem(at: url)
    }

    // MARK: The person's yes

    /// May the app use the microphone? Asked once by iOS; `then` hears the answer, and whether it was only given now.
    static func allowed(_ then: @escaping @MainActor (_ yes: Bool, _ asked: Bool) -> Void) {
        if inCheck { return then(true, false) }
        let session = AVAudioSession.sharedInstance()
        switch session.recordPermission {
        case .granted: then(true, false)
        case .denied: then(false, false)
        default: session.requestRecordPermission { yes in Task { @MainActor in then(yes, true) } }
        }
    }

    // MARK: A check in a simulator

    /// A check records nobody: a simulator's microphone is its Mac's. It gets a soft hum in the same format instead.
    private static var inCheck: Bool {
        #if targetEnvironment(simulator)
        return ProcessInfo.processInfo.environment["WEAVE_CHECK"] != nil
        #else
        return false
        #endif
    }

    private static func hum(to url: URL, for seconds: TimeInterval) {
        #if targetEnvironment(simulator)
        guard let file = try? AVAudioFile(forWriting: url, settings: Voice.format),
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(seconds * 24_000)), let samples = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = buffer.frameCapacity
        for i in 0..<Int(buffer.frameLength) {
            let t = Float(i) / 24_000
            samples[i] = 0.004 * sin(t * 2 * .pi * 220) * (1 + sin(t * 5))
        }
        try? file.write(from: buffer)
        #endif
    }
}

/// What stands over the line to write in while something is recorded: how long it is, how loud, a way out of it. While
/// the finger holds the button it says where to slide; with the hands free it has a button to throw the recording away.
final class VoiceBar: UIView {
    var onDiscard: (() -> Void)?
    private let dot = UIView()
    private let time = UILabel()
    private let levels = WaveView()
    private let hint = UILabel()
    private let bin = UIButton(type: .system)
    private var loud: [CGFloat] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.surface
        layer.cornerRadius = 21
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = Theme.hairline.cgColor
        clipsToBounds = true
        dot.backgroundColor = Theme.coral
        dot.layer.cornerRadius = 5
        time.font = .monospacedDigitSystemFont(ofSize: 16, weight: .semibold)
        time.textColor = Theme.ink
        time.accessibilityIdentifier = "voice-time"
        time.setContentCompressionResistancePriority(.required, for: .horizontal)
        hint.text = "‹ Slide to cancel"
        hint.font = Theme.font(14, .medium, rounded: true, like: .subheadline)
        hint.textColor = Theme.soft
        hint.setContentCompressionResistancePriority(.required, for: .horizontal)
        levels.played = 1
        bin.setImage(UIImage(systemName: "trash", withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)), for: .normal)
        bin.tintColor = Theme.link
        bin.accessibilityLabel = "Discard recording"
        bin.addAction(UIAction { [weak self] _ in self?.onDiscard?() }, for: .touchUpInside)
        let row = UIStackView(arrangedSubviews: [bin, dot, time, levels, hint])
        row.alignment = .center
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            dot.widthAnchor.constraint(equalToConstant: 10),
            dot.heightAnchor.constraint(equalToConstant: 10),
            bin.widthAnchor.constraint(equalToConstant: 30),
            bin.heightAnchor.constraint(equalToConstant: 40),
            levels.heightAnchor.constraint(equalToConstant: 24),
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            row.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func begin(held: Bool) {
        loud = []
        levels.heights = []
        time.text = Voice.clock(0)
        bin.isHidden = held
        hint.isHidden = !held
        hint.alpha = 1
        dot.alpha = 1
    }

    func tick(_ seconds: TimeInterval, _ level: CGFloat) {
        time.text = Voice.clock(Int(seconds))
        // It blinks with the time, once a second.
        dot.alpha = 0.3 + 0.7 * abs(cos(seconds * .pi))
        loud.append(level)
        let fits = max(1, Int(levels.bounds.width / WaveView.step))
        if loud.count > fits { loud.removeFirst(loud.count - fits) }
        levels.heights = loud
    }

    /// How far the finger has slid towards letting go of it, 0 to 1.
    func slid(_ part: CGFloat) { hint.alpha = 1 - 0.8 * part }

    /// It stopped and waits to be sent or thrown away.
    func waits() {
        dot.alpha = 0.25
        bin.isHidden = false
        hint.isHidden = true
    }
}

// MARK: - Playing

/// Plays voice messages, one at a time, wherever their lines are: a line that scrolled away and back finds it playing.
@MainActor
final class VoicePlayer: NSObject, AVAudioPlayerDelegate {
    static let shared = VoicePlayer()
    /// Said when it starts, moves on, pauses or ends; the object is the file's reference.
    static let changed = Notification.Name("VoicePlayerChanged")
    static let rates: [Float] = [1, 1.5, 2]

    private var player: AVAudioPlayer?
    private(set) var ref: String?
    private(set) var rate: Float = 1
    private var timer: Timer?
    /// Where each was left, to go on from there.
    private var left: [String: TimeInterval] = [:]
    private var watching: NSObjectProtocol?

    func isPlaying(_ ref: String) -> Bool { self.ref == ref && player?.isPlaying == true }
    func time(of ref: String) -> TimeInterval { self.ref == ref ? player?.currentTime ?? 0 : left[ref] ?? 0 }

    func toggle(_ ref: String, at url: URL) throws {
        if isPlaying(ref) { return pause() }
        if self.ref != ref {
            stop()
            let next = try AVAudioPlayer(contentsOf: url)
            next.delegate = self
            next.enableRate = true
            next.currentTime = left[ref] ?? 0
            player = next
            self.ref = ref
            watching = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { if self?.player?.isPlaying == true { self?.pause() } }
            }
        }
        // Heard with the ringer off too: the person asked for it.
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio)
        try session.setActive(true)
        player?.rate = rate
        player?.play()
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.say() } }
        RunLoop.main.add(timer, forMode: .common)
        self.timer?.invalidate()
        self.timer = timer
        say()
    }

    func pause() {
        player?.pause()
        timer?.invalidate()
        if let ref, let player { left[ref] = player.currentTime }
        say()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// No longer this one at all.
    func stop() {
        guard player != nil else { return }
        pause()
        player = nil
        ref = nil
        watching.map(NotificationCenter.default.removeObserver)
        watching = nil
    }

    func seek(_ ref: String, to time: TimeInterval) {
        left[ref] = time
        if self.ref == ref { player?.currentTime = time }
        NotificationCenter.default.post(name: Self.changed, object: ref)
    }

    func nextRate() {
        rate = Self.rates[((Self.rates.firstIndex(of: rate) ?? 0) + 1) % Self.rates.count]
        player?.rate = rate
        say()
    }

    private func say() {
        if let ref { NotificationCenter.default.post(name: Self.changed, object: ref) }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            guard self.player === player, let ended = self.ref else { return }
            self.stop()
            self.left[ended] = nil
            NotificationCenter.default.post(name: Self.changed, object: ended)
        }
    }
}

/// How loud a sound is along its length, as bars; those that were heard in the person's colour.
final class WaveView: UIView {
    static let step: CGFloat = 5
    var heights: [CGFloat] = [] { didSet { setNeedsDisplay() } }
    /// How much of it was heard, 0 to 1.
    var played: CGFloat = 0 { didSet { if played != oldValue { setNeedsDisplay() } } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        backgroundColor = .clear
        contentMode = .redraw
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func draw(_ rect: CGRect) {
        // Before the sound is here: a quiet line of dots.
        let shown = heights.isEmpty ? [CGFloat](repeating: 0, count: max(1, Int(bounds.width / Self.step))) : heights
        for (i, height) in shown.enumerated() {
            let tall = max(3, height * bounds.height)
            let bar = CGRect(x: CGFloat(i) * Self.step, y: (bounds.height - tall) / 2, width: 3, height: tall)
            guard bar.maxX <= bounds.width + 1 else { break }
            ((CGFloat(i) + 0.5) / CGFloat(shown.count) <= played && !heights.isEmpty ? Theme.coral : Theme.faint).setFill()
            UIBezierPath(roundedRect: bar, cornerRadius: 1.5).fill()
        }
    }

    /// The bars of sounds read before.
    @MainActor private static var kept: [String: [CGFloat]] = [:]
    nonisolated static let bars = 32

    /// The bars of a sound file, the loudest as high as there is room.
    @MainActor
    static func bars(of ref: String, at url: URL) async -> [CGFloat] {
        if let known = kept[ref] { return known }
        let read = await Task.detached(priority: .utility) { () -> [CGFloat] in
            guard let file = try? AVAudioFile(forReading: url), file.length > 0 else { return [] }
            let each = max(1, Int(file.length) / bars)
            guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(each)) else { return [] }
            var loud: [Float] = []
            while loud.count < bars, (try? file.read(into: buffer, frameCount: AVAudioFrameCount(each))) != nil, buffer.frameLength > 0, let samples = buffer.floatChannelData?[0] {
                var sum: Float = 0
                for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
                loud.append((sum / Float(buffer.frameLength)).squareRoot())
            }
            let most = max(loud.max() ?? 0, 0.0001)
            // Roots, so that the quiet parts still show.
            return loud.map { CGFloat(($0 / most).squareRoot()) }
        }.value
        if !read.isEmpty { kept[ref] = read }
        return read
    }
}

/// A voice message in the stream: play and pause, its waveform (a tap or a slide on it goes there), how long it is, and
/// how fast it plays (always there: a button that came and went would move the line). It is brought by itself, being small, so that a tap plays at once.
final class VoiceRow: UIView, UIGestureRecognizerDelegate {
    private let button = UIButton(type: .system)
    private let wave = WaveView()
    private let time = UILabel()
    private let speed = UIButton(type: .system)
    private var file: Message.Attachment?
    /// It was tapped before it was here: it plays once it is.
    private var wanted = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.surface
        layer.cornerRadius = 22
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = Theme.hairline.cgColor
        var look = UIButton.Configuration.filled()
        look.baseBackgroundColor = Theme.coral
        look.baseForegroundColor = Theme.onColour
        look.cornerStyle = .capsule
        look.contentInsets = .zero
        button.configuration = look
        button.addTarget(self, action: #selector(tapped), for: .touchUpInside)
        button.accessibilityIdentifier = "voice-play"
        time.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
        time.textColor = Theme.soft
        time.accessibilityIdentifier = "voice-left"
        time.setContentCompressionResistancePriority(.required, for: .horizontal)
        speed.titleLabel?.font = Theme.font(13, .bold, rounded: true, like: .footnote)
        speed.tintColor = Theme.soft
        speed.widthAnchor.constraint(equalToConstant: 34).isActive = true
        speed.accessibilityLabel = "Speed"
        speed.accessibilityIdentifier = "voice-speed"
        speed.addAction(UIAction { _ in VoicePlayer.shared.nextRate() }, for: .touchUpInside)
        wave.isAccessibilityElement = false
        wave.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(sought(_:))))
        let slide = UIPanGestureRecognizer(target: self, action: #selector(sought(_:)))
        slide.delegate = self
        wave.addGestureRecognizer(slide)
        let row = UIStackView(arrangedSubviews: [button, wave, time, speed])
        row.alignment = .center
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        // Just under required: a hidden row has no height in its stack.
        let bottom = row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -5)
        bottom.priority = UILayoutPriority(999)
        NSLayoutConstraint.activate([
            button.widthAnchor.constraint(equalToConstant: 34),
            button.heightAnchor.constraint(equalToConstant: 34),
            wave.widthAnchor.constraint(equalToConstant: CGFloat(WaveView.bars) * WaveView.step),
            wave.heightAnchor.constraint(equalToConstant: 28),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 5),
            bottom,
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 5),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(changed(_:)), name: VoicePlayer.changed, object: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    override func traitCollectionDidChange(_ before: UITraitCollection?) {
        super.traitCollectionDidChange(before)
        layer.borderColor = Theme.hairline.cgColor
    }

    private var length: TimeInterval { TimeInterval(max(1, file?.voiceSeconds ?? 1)) }

    func show(_ file: Message.Attachment?) {
        if file?.ref != self.file?.ref {
            wanted = false
            wave.heights = []
        }
        self.file = file
        isHidden = file == nil
        guard let file else { return }
        switch ChatFiles.shared.state(of: file) {
        case .away: ChatFiles.shared.bring(file) { _ in }
        case .here(let url):
            if wanted {
                wanted = false
                play(url)
            }
            Task { @MainActor in
                let bars = await WaveView.bars(of: file.ref, at: url)
                if self.file?.ref == file.ref, self.wave.heights != bars { self.wave.heights = bars }
            }
        case .coming, .failed: break
        }
        update()
    }

    private func update() {
        guard let file else { return }
        let player = VoicePlayer.shared
        let playing = player.isPlaying(file.ref)
        let at = player.time(of: file.ref)
        var symbol = playing ? "pause.fill" : "play.fill"
        var says = playing ? "Pause" : "Play voice message"
        var busy = false
        switch ChatFiles.shared.state(of: file) {
        case .coming, .away: busy = wanted
        case .failed:
            symbol = "arrow.clockwise"
            says = "Bring voice message again"
        case .here: break
        }
        button.configuration?.showsActivityIndicator = busy
        button.configuration?.image = busy ? nil : UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .bold))
        button.accessibilityLabel = says
        wave.played = CGFloat(min(1, at / length))
        time.text = Voice.clock(at > 0 ? Int(at) : file.voiceSeconds ?? 0)
        let rate = player.rate
        speed.setTitle((rate == rate.rounded() ? "\(Int(rate))" : "\(rate)") + "×", for: .normal)
        speed.accessibilityValue = speed.title(for: .normal)
    }

    private func play(_ url: URL) {
        guard let file else { return }
        do {
            try VoicePlayer.shared.toggle(file.ref, at: url)
        } catch {
            Log.say("chat [voice] not played: \(error.localizedDescription)")
        }
    }

    @objc private func tapped() {
        guard let file else { return }
        switch ChatFiles.shared.state(of: file) {
        case .here(let url): play(url)
        case .coming: wanted = true
        case .away, .failed:
            wanted = true
            ChatFiles.shared.bring(file) { _ in }
        }
        update()
    }

    @objc private func sought(_ gesture: UIGestureRecognizer) {
        guard let file, wave.bounds.width > 0 else { return }
        let part = max(0, min(1, gesture.location(in: wave).x / wave.bounds.width))
        // Not quite to the end, which would be its end.
        VoicePlayer.shared.seek(file.ref, to: min(TimeInterval(part) * length, length - 0.2))
    }

    @objc private func changed(_ note: Notification) {
        if note.object as? String == file?.ref { update() }
    }

    /// A slide along it, not one that scrolls the chat.
    override func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
        guard let slide = gesture as? UIPanGestureRecognizer, slide.view === wave else { return true }
        let way = slide.velocity(in: wave)
        return abs(way.x) > abs(way.y)
    }
}
