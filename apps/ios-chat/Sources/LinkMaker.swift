import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit
import WeaveNode

/*
 * Making a Weave link (https://web.martl.io/j/…), as on the desktop and in Weave Web (apps/desktop/src/renderer/share.tsx
 * and onboardlinks.tsx): one link that makes a newcomer's account, makes you friends, lets them in and opens what it
 * leads to. Where it leads is where the person is: a group, a project, a board, a post. Then the same three steps with
 * the same words and the same choices made already: who gets it and a message for them, access, its preview.
 */

/// Where a link leads, as the node's `createOnboardLink` takes it, and how its steps name it.
struct LinkAim {
    let space: String
    var board: String?
    var post: String?
    /// What it opens, by name: the place's, the board's title, the post's.
    let title: String

    var target: [String: Any] {
        if let post { return ["kind": "post", "space": space, "post": post] }
        if let board { return ["kind": "board", "space": space, "board": board] }
        return ["kind": "space", "space": space]
    }
}

/// A place a link may let people into, as the node lists it (`spaces`).
struct OpenPlace: Decodable, Identifiable {
    let id: String
    let kind: String
    let name: String
    let icon: String?
    let background: String?
    let mayInvite: Bool?
    let closed: Bool?

    /// A project's maintainers make its links, any member a group's or community's.
    var mayShare: Bool { kind != "direct" && closed != true && mayInvite == true }

    static func all() async throws -> [OpenPlace] {
        let all: [OpenPlace] = try await AppDelegate.node.call("spaces")
        return all.filter(\.mayShare)
    }
}

@MainActor
enum LinkMaker {
    /// The Share button on a screen, if the person may invite into its place; left of what stands there.
    static func offer(on screen: UIViewController, to aim: LinkAim) {
        Task { @MainActor [weak screen] in
            guard let places = try? await OpenPlace.all(), places.contains(where: { $0.id == aim.space }), let screen else { return }
            let share = UIBarButtonItem(image: UIImage(systemName: "square.and.arrow.up"), primaryAction: UIAction(image: UIImage(systemName: "square.and.arrow.up")) { [weak screen] _ in screen.map { open(aim, from: $0) } })
            share.accessibilityLabel = "Share"
            share.tintColor = Theme.ink
            screen.navigationItem.rightBarButtonItems = (screen.navigationItem.rightBarButtonItems ?? []) + [share]
        }
    }

    static func open(_ aim: LinkAim, from screen: UIViewController) {
        Task { @MainActor in
            do {
                let places = try await OpenPlace.all()
                guard places.contains(where: { $0.id == aim.space }) else { return tell("You can't invite anyone here.", on: screen) }
                let me = (try? await AppDelegate.node.call("profile") as? [String: Any])?["name"] as? String ?? ""
                let maker = UIHostingController(rootView: LinkMakerView(making: Making(aim: aim, places: places, me: me)))
                maker.view.tintColor = Theme.coral
                screen.present(maker, animated: true)
            } catch {
                tell(error.localizedDescription, on: screen)
            }
        }
    }

    private static func tell(_ text: String, on screen: UIViewController) {
        let say = UIAlertController(title: nil, message: text, preferredStyle: .alert)
        say.addAction(UIAlertAction(title: "OK", style: .default))
        screen.present(say, animated: true)
    }
}

/// What is chosen for the link, and the link once it is made.
@MainActor
private final class Making: ObservableObject {
    enum Picture: Equatable {
        /// Weave's own mark.
        case weave
        /// One from the places it leads to (a wblob: reference).
        case ofPlace(String)
        case none
    }

    let aim: LinkAim
    let places: [OpenPlace]
    @Published var step = 1
    @Published var message = ""
    /// More places it lets them into, beside the one it opens.
    @Published var also: [String] = []
    /// How often it can be used; 0: any number of times.
    @Published var uses = 0
    /// For how many days.
    @Published var days = 30.0
    @Published var confirm = false
    @Published var title: String
    @Published var line: String
    @Published var picture = Picture.weave
    @Published var noPreview = false
    @Published var pictures: [(ref: String, image: UIImage)] = []
    @Published var making = false
    @Published var problem: String?
    @Published var link: String?

    static let uses = [0, 1, 10, 50]
    /// Half an hour (a hair more, so that no rounding makes it less), a day, a week, a month.
    static let days = [0.0209, 1.0, 7.0, 30.0]
    /// What a link card's picture may weigh at the storage node.
    private static let heaviest = 300 * 1024
    /// Where links live: Weave Web's page, which the node takes by itself. A check says one of its own.
    private static let page = ProcessInfo.processInfo.environment["WEAVE_LINK_PAGE"]
    static var site: String { page.flatMap { URL(string: $0)?.host } ?? "web.martl.io" }

    init(aim: LinkAim, places: [OpenPlace], me: String) {
        self.aim = aim
        self.places = places
        title = aim.title
        line = "\(me) invites you to \(aim.title) on Weave"
    }

    var opens: OpenPlace? { places.first { $0.id == aim.space } }
    /// Every place it lets them into: the one it opens first.
    var joins: [OpenPlace] { [opens].compactMap { $0 } + also.compactMap { id in places.first { $0.id == id } } }
    var others: [OpenPlace] { places.filter { $0.id != aim.space }.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending } }

    /// The pictures there are to choose: the places' own and those in their posts.
    func findPictures() async {
        var refs: [String] = joins.flatMap { [$0.background, $0.icon] }.compactMap { $0 }
        for place in joins {
            let posts: [Post] = (try? await AppDelegate.node.call("posts", [["space": place.id, "sort": "new"]])) ?? []
            refs += posts.compactMap(\.image)
        }
        var found: [(ref: String, image: UIImage)] = []
        for ref in refs where !ref.isEmpty && !found.contains(where: { $0.ref == ref }) && found.count < 20 {
            if let image = await Pictures.get(ref) { found.append((ref, image)) }
        }
        pictures = found
    }

    func image(of picture: Picture) -> UIImage? {
        switch picture {
        case .weave: return UIImage(named: "Mark")
        case .ofPlace(let ref): return pictures.first { $0.ref == ref }?.image
        case .none: return nil
        }
    }

    /// A picture as a PNG the storage node takes: smaller each try until it fits.
    private static func png(_ image: UIImage) -> Data? {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.preferredRange = .standard
        let large = max(image.size.width * image.scale, image.size.height * image.scale)
        var most: CGFloat = 1200
        while most >= 150, large > 0 {
            let by = min(1, most / large) * image.scale
            let size = CGSize(width: max(1, (image.size.width * by).rounded()), height: max(1, (image.size.height * by).rounded()))
            let data = UIGraphicsImageRenderer(size: size, format: format).pngData { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
            if data.count <= heaviest { return data }
            most = (most * 0.75).rounded()
        }
        return nil
    }

    func make() async {
        guard !making else { return }
        making = true
        problem = nil
        defer { making = false }
        var asking: [String: Any] = ["target": aim.target, "also": also, "friends": true, "play": false, "ask": confirm, "days": days]
        if let page = Self.page { asking["page"] = page }
        let said = message.trimmingCharacters(in: .whitespacesAndNewlines)
        if !said.isEmpty { asking["welcome"] = said }
        if uses > 0 { asking["uses"] = uses }
        if noPreview {
            asking["preview"] = false
        } else {
            // What the card shows is what it says.
            let png = image(of: picture).flatMap(Self.png)
            asking["preview"] = ["title": title, "text": line, "image": png.map { ["png": $0.base64EncodedString()] as Any } ?? "none"]
        }
        do {
            guard let made = try await AppDelegate.node.call("createOnboardLink", [asking]) as? [String: Any], let link = made["link"] as? String else { return }
            self.link = link
        } catch {
            Log.say("chat [links] not made: \(error.localizedDescription)")
            problem = error.localizedDescription
        }
    }
}

private struct LinkMakerView: View {
    @StateObject var making: Making
    @Environment(\.dismiss) private var dismiss

    private let steps = ["Make a link", "Access", "Link preview"]

    var body: some View {
        NavigationView {
            Group {
                if let link = making.link {
                    Made(link: link)
                } else {
                    Form {
                        switch making.step {
                        case 1: who
                        case 2: access
                        default: preview
                        }
                        if let problem = making.problem {
                            Text(problem).foregroundColor(Color(Theme.link))
                        }
                    }
                    .modifier(OnGround())
                    .safeAreaInset(edge: .bottom) { next }
                }
            }
            .navigationTitle(making.link == nil ? steps[making.step - 1] : "Your link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    if making.link == nil {
                        Button(making.step > 1 ? "Back" : "Cancel") { if making.step > 1 { making.step -= 1 } else { dismiss() } }.disabled(making.making)
                    }
                }
                ToolbarItem(placement: .navigationBarTrailing) {
                    if making.link != nil {
                        Button("Done") { dismiss() }
                    } else {
                        Text("\(making.step) of \(steps.count)").font(.footnote).foregroundColor(Color(Theme.soft))
                    }
                }
            }
        }
        .navigationViewStyle(.stack)
        .tint(Color(Theme.link))
        .interactiveDismissDisabled(making.making)
    }

    private var next: some View {
        Button {
            if making.step < steps.count { making.step += 1 } else { Task { await making.make() } }
        } label: {
            ZStack {
                Text(making.step < steps.count ? "Next" : "Make the link").opacity(making.making ? 0 : 1)
                if making.making { ProgressView().tint(Color(Theme.onColour)) }
            }
            .font(.system(.headline, design: .rounded).weight(.bold))
            .foregroundColor(Color(Theme.onColour))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 16)
            .background(Color(Theme.coral), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .disabled(making.making)
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
        .background(.bar)
    }

    // MARK: - Who gets it

    @ViewBuilder private var who: some View {
        Section {
            TextField("Glad you’re here!", text: $making.message).accessibilityIdentifier("link-message")
        } header: {
            Text("Message")
        } footer: {
            Text("Whoever arrives with the link sees this message first.")
        }
        Section {
            row("arrow.right.circle.fill", "Opens", opens)
            ForEach(making.joins) { place in
                HStack {
                    row("checkmark.circle.fill", "Becomes part of", place.name)
                    if place.id != making.aim.space {
                        Button { making.also.removeAll { $0 == place.id } } label: { Image(systemName: "xmark.circle.fill").foregroundColor(Color(Theme.faint)) }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Take \(place.name) out of the link")
                    }
                }
            }
            row("heart.circle.fill", "Becomes", "your friend")
            if making.others.contains(where: { !making.also.contains($0.id) }) {
                Menu {
                    ForEach(making.others.filter { !making.also.contains($0.id) }) { place in
                        Button(place.name) { making.also.append(place.id) }
                    }
                } label: {
                    Label("Add to more places", systemImage: "plus")
                }
            }
        } header: {
            Text("Whoever gets this link")
        }
    }

    private var opens: String {
        guard let place = making.opens, making.aim.board != nil || making.aim.post != nil else { return making.aim.title }
        return "\(place.name) › \(making.aim.title)"
    }

    private func row(_ symbol: String, _ what: String, _ which: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).foregroundColor(Color(Theme.link)).font(.title3)
            VStack(alignment: .leading, spacing: 2) {
                Text(what).font(.footnote).foregroundColor(Color(Theme.soft))
                Text(which).fontWeight(.semibold)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: - Access

    @ViewBuilder private var access: some View {
        Section {
            Picker("Can be used", selection: $making.uses) {
                ForEach(Making.uses, id: \.self) { n in Text(n == 0 ? "any number of times" : n == 1 ? "once" : "\(n) times").tag(n) }
            }
            .pickerStyle(.menu)
            Picker("Expires after", selection: $making.days) {
                ForEach(Making.days, id: \.self) { n in Text(n < 1 ? "30 minutes" : n == 1 ? "1 day" : "\(Int(n)) days").tag(n) }
            }
            .pickerStyle(.menu)
        } footer: {
            Text("Who is in already uses up nothing: for them the link just opens.")
        }
        Section {
            Toggle("Needs confirmation", isOn: $making.confirm)
        } footer: {
            Text("Everyone who comes with the link knocks, and you let them in.")
        }
    }

    // MARK: - Its preview

    @ViewBuilder private var preview: some View {
        Section {
            HStack(alignment: .top, spacing: 12) {
                if let image = making.image(of: making.picture) {
                    Image(uiImage: image).resizable().scaledToFill().frame(width: 72, height: 72).clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous)).accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 4) {
                    TextField(making.aim.title, text: $making.title).font(.headline).accessibilityLabel("Title of the preview")
                    TextField("", text: $making.line).font(.subheadline).accessibilityLabel("Text of the preview")
                    Text(Making.site).font(.footnote).foregroundColor(Color(Theme.soft))
                }
            }
            .padding(.vertical, 4)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    choice(.weave, "Weave")
                    ForEach(making.pictures, id: \.ref) { choice(.ofPlace($0.ref), "Picture") }
                    choice(.none, "No picture")
                }
                .padding(.vertical, 4)
            }
        } footer: {
            Text("The card’s title, line and picture are open: anyone with the link sees them, and so does the storage node. Everything else in the link stays sealed.")
        }
        .disabled(making.noPreview)
        .opacity(making.noPreview ? 0.4 : 1)
        .task(id: making.also) { await making.findPictures() }
        Section { Toggle("No link preview", isOn: $making.noPreview) }
    }

    private func choice(_ picture: Making.Picture, _ name: String) -> some View {
        Button { making.picture = picture } label: {
            ZStack {
                if let image = making.image(of: picture) { Image(uiImage: image).resizable().scaledToFill() } else { Image(systemName: "nosign").foregroundColor(Color(Theme.soft)) }
            }
            .frame(width: 48, height: 48)
            .background(Color(Theme.raised))
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color(Theme.coral), lineWidth: making.picture == picture ? 3 : 0))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(name)
        .accessibilityAddTraits(making.picture == picture ? .isSelected : [])
    }
}

/// The form on the app's own ground, where iOS lets it (from 16 on).
private struct OnGround: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 16.0, *) { content.scrollContentBackground(.hidden).background(Color(Theme.ground)) } else { content }
    }
}

/// The link, made: to show as a code, to send on, to copy.
private struct Made: View {
    let link: String
    @State private var copied = false
    @State private var sharing = false

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                if let code = Self.code(link) {
                    Image(uiImage: code).interpolation(.none).resizable().scaledToFit().frame(width: 220, height: 220)
                        .padding(14)
                        .background(.white, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                        .accessibilityLabel("The link as a code to scan")
                }
                Text(link).font(.footnote.monospaced()).foregroundColor(Color(Theme.soft)).multilineTextAlignment(.center).textSelection(.enabled).accessibilityIdentifier("link-made")
                Text("Send it to friends; it works on a phone too, with or without Weave.").font(.subheadline).multilineTextAlignment(.center)
                Button { sharing = true } label: {
                    Label("Send link", systemImage: "square.and.arrow.up")
                        .font(.system(.headline, design: .rounded).weight(.bold)).foregroundColor(Color(Theme.onColour))
                        .frame(maxWidth: .infinity).padding(.vertical, 16)
                        .background(Color(Theme.coral), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                }
                Button {
                    UIPasteboard.general.string = link
                    copied = true
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc").font(.system(.headline, design: .rounded)).frame(maxWidth: .infinity).padding(.vertical, 8)
                }
            }
            .padding(24)
        }
        .background(Color(Theme.ground).ignoresSafeArea())
        .sheet(isPresented: $sharing) { Sending(link: link) }
    }

    private static func code(_ text: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let made = filter.outputImage, let image = CIContext().createCGImage(made, from: made.extent) else { return nil }
        return UIImage(cgImage: image)
    }
}

/// iOS's own sheet to send something on.
private struct Sending: UIViewControllerRepresentable {
    let link: String

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [URL(string: link).map { $0 as Any } ?? link], applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
