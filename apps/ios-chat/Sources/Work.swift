import UIKit
import WeaveNode

/*
 * A project's work: issues and proposals. Each is a post of its board (so it is listed, opened, voted up and talked
 * about as one), with more to it: an issue has a state and may be someone's, a proposal is decided by its members'
 * votes until its deadline. That more stands under the post, where its chat is (WorkPanel), and is what the node says
 * of it (`issues`, `proposals`).
 */

/// What an issue is beyond its post.
struct IssueFacts: Decodable {
    let id: String
    let status: String
    let labels: [String]
    let assignee: Message.Actor?

    static let states = ["open", "in-progress", "done", "closed"]

    static func word(_ status: String) -> String {
        switch status {
        case "open": return "Open"
        case "in-progress": return "In progress"
        case "done": return "Done"
        case "closed": return "Closed"
        default: return status
        }
    }

    static func colour(_ status: String) -> UIColor {
        switch status {
        case "open": return Theme.coral
        case "in-progress": return UIColor(light: 0xB98900, dark: 0xF5E271)
        case "done": return UIColor(light: 0x1E9E6A, dark: 0x5BE1A8)
        default: return Theme.soft
        }
    }
}

/// What a proposal is beyond its post.
struct ProposalFacts: Decodable {
    struct Mine: Decodable {
        let choice: String
        /// Whose vote counts for the person's, if they handed theirs on.
        let via: Message.Actor?
    }

    let id: String
    let deadline: String
    let yes: Int
    let no: Int
    let abstain: Int
    let voted: Int
    let eligible: Int
    let quorum: Int
    let quorumReached: Bool
    let closed: Bool
    let passed: Bool
    let myVote: Mine?

    /// How it stands, in a line: decided, or how long it is open and what it still needs.
    var standing: String {
        if closed { return passed ? "Passed" : quorumReached ? "Rejected" : "Not decided: too few voted" }
        var said = "\(voted) of \(eligible) voted"
        if quorum > 0 { said += quorumReached ? " · enough to decide" : " · \(max(0, quorum - voted)) more needed" }
        if let until = Times.date(deadline) {
            let left = until.timeIntervalSinceNow
            if left > 0 {
                let hours = Int(left / 3600)
                said += hours >= 48 ? " · \(hours / 24) days left" : hours >= 1 ? " · \(hours) h left" : " · \(max(1, Int(left / 60))) min left"
            }
        }
        return said
    }

    /// In a board's line.
    var brief: String { closed ? (passed ? "Passed" : "Rejected") : "\(yes) yes · \(no) no" }
}

/// Under a post that is an issue or a proposal: its state, and what the person may do about it.
final class WorkPanel: UIStackView {
    /// The issue gets this state.
    var onStatus: ((String) -> Void)?
    /// The person takes the issue.
    var onTake: (() -> Void)?
    /// The person votes yes, no or abstain.
    var onChoice: ((String) -> Void)?

    private let state = UIButton(type: .system)
    private let take = UIButton(type: .system)
    private let whose = UILabel()
    private let labels = UILabel()
    private let bar = TallyBar()
    private let standing = UILabel()
    private let mine = UILabel()
    private var choices: [UIButton] = []
    private let issueRow = UIStackView()
    private let voteRow = UIStackView()

    override init(frame: CGRect) {
        super.init(frame: frame)
        axis = .vertical
        spacing = 10
        isLayoutMarginsRelativeArrangement = true
        layoutMargins = UIEdgeInsets(top: 12, left: 14, bottom: 12, right: 14)
        let ground = UIView()
        ground.backgroundColor = Theme.surface
        ground.layer.cornerRadius = 16
        ground.layer.cornerCurve = .continuous
        ground.layer.borderWidth = 1
        ground.layer.borderColor = Theme.hairline.cgColor
        ground.translatesAutoresizingMaskIntoConstraints = false
        insertSubview(ground, at: 0)
        NSLayoutConstraint.activate([ground.topAnchor.constraint(equalTo: topAnchor), ground.bottomAnchor.constraint(equalTo: bottomAnchor), ground.leadingAnchor.constraint(equalTo: leadingAnchor), ground.trailingAnchor.constraint(equalTo: trailingAnchor)])

        state.showsMenuAsPrimaryAction = true
        state.accessibilityIdentifier = "issue-state"
        take.accessibilityIdentifier = "issue-take"
        take.addTarget(self, action: #selector(taken), for: .touchUpInside)
        var taking = UIButton.Configuration.tinted()
        taking.baseBackgroundColor = Theme.ink
        taking.baseForegroundColor = Theme.ink
        taking.cornerStyle = .capsule
        taking.contentInsets = NSDirectionalEdgeInsets(top: 7, leading: 13, bottom: 7, trailing: 13)
        taking.attributedTitle = AttributedString("Take it", attributes: AttributeContainer([.font: Theme.font(14, .bold, rounded: true, like: .subheadline)]))
        take.configuration = taking
        whose.font = Theme.font(14, .medium, like: .subheadline)
        whose.textColor = Theme.soft
        whose.accessibilityIdentifier = "issue-whose"
        for part in [state, whose, take, UIView()] { issueRow.addArrangedSubview(part) }
        issueRow.spacing = 10
        issueRow.alignment = .center
        labels.font = Theme.font(13, .medium, like: .footnote)
        labels.textColor = Theme.soft
        labels.numberOfLines = 0

        standing.font = Theme.font(14, .medium, like: .subheadline)
        standing.textColor = Theme.soft
        standing.numberOfLines = 0
        standing.accessibilityIdentifier = "proposal-standing"
        mine.font = Theme.font(13, .medium, like: .footnote)
        mine.textColor = Theme.soft
        mine.numberOfLines = 0
        voteRow.spacing = 8
        voteRow.distribution = .fillEqually
        for (i, name) in ["Yes", "No", "Abstain"].enumerated() {
            let button = UIButton(type: .system)
            button.tag = i
            button.accessibilityIdentifier = "vote-\(name.lowercased())"
            button.addTarget(self, action: #selector(chose(_:)), for: .touchUpInside)
            choices.append(button)
            voteRow.addArrangedSubview(button)
        }
        for part in [issueRow, labels, bar, standing, voteRow, mine] as [UIView] { addArrangedSubview(part) }
        isHidden = true
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError("no storyboard") }

    @objc private func taken() { onTake?() }

    @objc private func chose(_ button: UIButton) { onChoice?(["yes", "no", "abstain"][button.tag]) }

    func show(issue: IssueFacts?, proposal: ProposalFacts?) {
        isHidden = issue == nil && proposal == nil
        for part in [issueRow, labels] as [UIView] { part.isHidden = issue == nil }
        for part in [bar, standing, voteRow, mine] as [UIView] { part.isHidden = proposal == nil }
        if let issue {
            var look = UIButton.Configuration.filled()
            look.baseBackgroundColor = IssueFacts.colour(issue.status)
            look.baseForegroundColor = issue.status == "closed" ? .white : Theme.onColour
            look.cornerStyle = .capsule
            look.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10, weight: .bold))
            look.imagePlacement = .trailing
            look.imagePadding = 6
            look.contentInsets = NSDirectionalEdgeInsets(top: 7, leading: 13, bottom: 7, trailing: 11)
            look.attributedTitle = AttributedString(IssueFacts.word(issue.status), attributes: AttributeContainer([.font: Theme.font(14, .bold, rounded: true, like: .subheadline)]))
            state.configuration = look
            state.accessibilityValue = issue.status
            state.menu = UIMenu(children: IssueFacts.states.map { status in
                UIAction(title: IssueFacts.word(status), state: status == issue.status ? .on : .off) { [weak self] _ in self?.onStatus?(status) }
            })
            whose.text = issue.assignee.map { "Taken by \($0.name ?? String($0.did.suffix(8)))" }
            whose.isHidden = issue.assignee == nil
            take.isHidden = issue.assignee != nil || issue.status == "done" || issue.status == "closed"
            labels.text = issue.labels.map { "#\($0)" }.joined(separator: "  ")
            labels.isHidden = issue.labels.isEmpty
        }
        if let proposal {
            bar.show(yes: proposal.yes, no: proposal.no, abstain: proposal.abstain)
            standing.text = "\(proposal.yes) yes · \(proposal.no) no · \(proposal.abstain) abstain\n\(proposal.standing)"
            let chosen = proposal.myVote?.choice
            for (i, name) in ["yes", "no", "abstain"].enumerated() {
                var look = chosen == name ? UIButton.Configuration.filled() : UIButton.Configuration.tinted()
                let colour = i == 0 ? IssueFacts.colour("done") : i == 1 ? Theme.coral : Theme.soft
                look.baseBackgroundColor = colour
                look.baseForegroundColor = chosen == name ? (i == 2 ? UIColor.white : Theme.onColour) : colour
                look.cornerStyle = .capsule
                look.contentInsets = NSDirectionalEdgeInsets(top: 9, leading: 8, bottom: 9, trailing: 8)
                look.attributedTitle = AttributedString(["Yes", "No", "Abstain"][i], attributes: AttributeContainer([.font: Theme.font(15, .bold, rounded: true, like: .subheadline)]))
                choices[i].configuration = look
                choices[i].isEnabled = !proposal.closed
                choices[i].accessibilityValue = chosen == name ? "chosen" : ""
            }
            voteRow.isHidden = proposal.closed
            if let via = proposal.myVote?.via {
                mine.text = "Your vote counts as \(via.name ?? "someone")'s does, whom you gave it to. Voting yourself takes it back."
            } else {
                mine.text = proposal.closed ? chosen.map { "You voted \($0)." } : nil
            }
            mine.isHidden = (mine.text ?? "").isEmpty
        }
    }
}

/// How a proposal's votes stand, as one bar: for, against, neither.
final class TallyBar: UIView {
    private let parts = [UIView(), UIView(), UIView()]
    private var counts = [0, 0, 0]

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.raised
        layer.cornerRadius = 5
        clipsToBounds = true
        let colours = [IssueFacts.colour("done"), Theme.coral, Theme.faint]
        for (part, colour) in zip(parts, colours) {
            part.backgroundColor = colour
            addSubview(part)
        }
        heightAnchor.constraint(equalToConstant: 10).isActive = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("no storyboard") }

    func show(yes: Int, no: Int, abstain: Int) {
        counts = [yes, no, abstain]
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let all = CGFloat(max(1, counts.reduce(0, +)))
        var at: CGFloat = 0
        for (part, count) in zip(parts, counts) {
            let wide = bounds.width * CGFloat(count) / all
            part.frame = CGRect(x: at, y: 0, width: wide, height: bounds.height)
            at += wide
        }
    }
}
