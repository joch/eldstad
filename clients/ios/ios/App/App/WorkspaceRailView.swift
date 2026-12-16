import UIKit
import ImageIO

enum WorkspaceRailLogos {
    private static let directory = URL.cachesDirectory.appending(path: "WorkspaceRailLogos", directoryHint: .isDirectory)

    private static func file(for id: UUID) -> URL {
        directory.appending(path: "\(id.uuidString).png")
    }

    static func image(from data: Data) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) as String? == "public.png",
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...96).contains(width),
              let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...96).contains(height)
        else { return nil }
        return UIImage(data: data)
    }

    static func image(for id: UUID) -> UIImage? {
        guard let data = try? Data(contentsOf: file(for: id)), data.count <= 64 * 1024 else { return nil }
        return image(from: data)
    }

    static func save(_ data: Data, for id: UUID) {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? data.write(to: file(for: id), options: .atomic)
    }

    static func remove(for id: UUID) {
        try? FileManager.default.removeItem(at: file(for: id))
    }
}

final class WorkspaceRailView: UIView {
    struct Item: Equatable {
        let id: UUID
        let name: String
        let origin: String
    }

    static let width: CGFloat = 66
    // Center the first 50pt tile alongside the 52pt Mac or 54pt tablet header.
    private static let wideTopInset: CGFloat = ProcessInfo.processInfo.isEldstadRunningOnMac ? 1 : 2

    var onSelect: ((UUID) -> Void)?
    var onManage: (() -> Void)?
    var onNotifications: (() -> Void)?

    private lazy var manage = Self.railActionButton(icon: "plus", accessibilityLabel: "Manage workspaces") { [weak self] in
        self?.onManage?()
    }
    private lazy var notifications = Self.railActionButton(icon: "bell", accessibilityLabel: "Workspace notifications") { [weak self] in
        self?.onNotifications?()
    }
    private let scrollView = UIScrollView()
    private let stack = UIStackView()
    private var items: [Item] = []
    private var buttons: [UUID: WorkspaceRailButton] = [:]
    private var unreadActivityCounts: [UUID: Int] = [:]
    private var selectedID: UUID?
    private var compact = false
    private var shouldRevealSelection = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = WorkspaceRailColor.paper
        accessibilityContainerType = .semanticGroup
        accessibilityLabel = "Workspaces"

        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.alwaysBounceVertical = false

        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.spacing = 4
        stack.isLayoutMarginsRelativeArrangement = true
        stack.directionalLayoutMargins = NSDirectionalEdgeInsets(top: Self.wideTopInset, leading: 6, bottom: 8, trailing: 6)

        let trailingDivider = makeDivider()
        let footerDivider = makeDivider()
        addSubview(scrollView)
        scrollView.addSubview(stack)
        addSubview(trailingDivider)
        addSubview(footerDivider)
        addSubview(notifications)

        let safeArea = safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: safeArea.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: safeArea.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: trailingDivider.leadingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: footerDivider.topAnchor),

            stack.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
            stack.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor),

            trailingDivider.topAnchor.constraint(equalTo: safeArea.topAnchor),
            trailingDivider.trailingAnchor.constraint(equalTo: trailingAnchor),
            trailingDivider.bottomAnchor.constraint(equalTo: bottomAnchor),
            trailingDivider.widthAnchor.constraint(equalToConstant: 1),

            footerDivider.leadingAnchor.constraint(equalTo: safeArea.leadingAnchor, constant: 12),
            footerDivider.trailingAnchor.constraint(equalTo: trailingDivider.leadingAnchor, constant: -12),
            footerDivider.bottomAnchor.constraint(equalTo: notifications.topAnchor, constant: -5),
            footerDivider.heightAnchor.constraint(equalToConstant: 1),

            notifications.leadingAnchor.constraint(equalTo: safeArea.leadingAnchor, constant: 6),
            notifications.trailingAnchor.constraint(equalTo: trailingDivider.leadingAnchor, constant: -6),
            notifications.heightAnchor.constraint(equalToConstant: 44),
        ])
        stack.addArrangedSubview(manage)
        manage.heightAnchor.constraint(equalToConstant: 44).isActive = true
        notifications.bottomAnchor.constraint(equalTo: safeArea.bottomAnchor, constant: -7).isActive = true
    }

    private static func railActionButton(icon: String, accessibilityLabel: String,
                                         action: @escaping () -> Void) -> UIButton {
        let symbol = UIImage(systemName: icon, withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .semibold))
        let imageView = UIImageView(image: symbol?.withRenderingMode(.alwaysTemplate))
        imageView.tintColor = WorkspaceRailColor.quiet
        imageView.isAccessibilityElement = false
        imageView.translatesAutoresizingMaskIntoConstraints = false

        let button = UIButton(configuration: .plain(), primaryAction: UIAction { _ in action() })
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = accessibilityLabel
        button.toolTip = accessibilityLabel
        button.isPointerInteractionEnabled = true
        button.configurationUpdateHandler = { [weak imageView] button in
            imageView?.alpha = button.isHighlighted ? 0.65 : 1
        }
        button.addSubview(imageView)
        NSLayoutConstraint.activate([
            imageView.centerXAnchor.constraint(equalTo: button.centerXAnchor),
            imageView.centerYAnchor.constraint(equalTo: button.centerYAnchor),
        ])
        return button
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("Use init(frame:).")
    }

    override var intrinsicContentSize: CGSize {
        CGSize(width: Self.width, height: UIView.noIntrinsicMetric)
    }

    func setCompact(_ compact: Bool) {
        guard self.compact != compact else { return }
        self.compact = compact
        stack.directionalLayoutMargins.top = compact ? 11 : Self.wideTopInset
        shouldRevealSelection = true
        setNeedsLayout()
    }

    func setWorkspaces(_ items: [Item], selectedID: UUID) {
        if self.items != items {
            self.items = items
            buttons.values.forEach { $0.removeFromSuperview() }
            buttons.removeAll(keepingCapacity: true)
            let itemIDs = Set(items.map(\.id))
            unreadActivityCounts = unreadActivityCounts.filter { itemIDs.contains($0.key) }
            self.selectedID = nil

            // Reserve a distinct fallback even while workspace logos are loading.
            var monograms = Set<String>()
            for (index, item) in items.enumerated() {
                let initials = item.name.split(whereSeparator: \.isWhitespace).prefix(2).compactMap(\.first)
                    .map(String.init).joined().localizedUppercase
                var monogram = initials
                var suffix = 2
                while !monograms.insert(monogram).inserted {
                    monogram = "\(initials)\(suffix)"
                    suffix += 1
                }
                let button = WorkspaceRailButton(item: item, initials: monogram)
                button.setLogo(WorkspaceRailLogos.image(for: item.id))
                button.setUnreadActivityCount(unreadActivityCounts[item.id])
                button.addAction(UIAction { [weak self] _ in self?.onSelect?(item.id) }, for: .primaryActionTriggered)
                stack.insertArrangedSubview(button, at: index)
                buttons[item.id] = button
            }
        }
        select(selectedID)
    }

    func setLogo(_ data: Data?, for id: UUID) {
        if let data {
            guard let image = WorkspaceRailLogos.image(from: data) else { return }
            WorkspaceRailLogos.save(data, for: id)
            buttons[id]?.setLogo(image)
        } else {
            WorkspaceRailLogos.remove(for: id)
            buttons[id]?.setLogo(nil)
        }
    }

    func setUnreadActivityCount(_ count: Int?, for id: UUID) {
        let unread = count.flatMap { $0 > 0 ? $0 : nil }
        guard let button = buttons[id], unreadActivityCounts[id] != unread else { return }
        unreadActivityCounts[id] = unread
        button.setUnreadActivityCount(unread)
    }

    func select(_ id: UUID) {
        guard selectedID != id, let button = buttons[id] else { return }
        if let selectedID { buttons[selectedID]?.isSelected = false }
        selectedID = id
        button.isSelected = true
        shouldRevealSelection = true
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if shouldRevealSelection, let selectedID, let button = buttons[selectedID] {
            shouldRevealSelection = false
            scrollView.scrollRectToVisible(button.convert(button.bounds, to: scrollView), animated: false)
        }
    }

    private func makeDivider() -> UIView {
        let divider = UIView()
        divider.translatesAutoresizingMaskIntoConstraints = false
        divider.backgroundColor = WorkspaceRailColor.divider
        divider.isUserInteractionEnabled = false
        return divider
    }
}

private final class WorkspaceRailButton: UIButton {
    private let monogram = UILabel()
    private let logoView = UIImageView()
    private let selectionMark = UIView()
    private let unreadBadge = UIView()
    private let origin: String

    init(item: WorkspaceRailView.Item, initials: String) {
        origin = item.origin
        super.init(frame: .zero)
        isPointerInteractionEnabled = true
        isAccessibilityElement = true
        accessibilityLabel = "Switch to \(item.name)"
        accessibilityValue = item.origin

        let identity = "\(item.name)\n\(item.origin)"
        toolTip = identity
        menu = UIMenu(title: identity, children: [
            UIAction(title: "Switch workspace") { [weak self] _ in
                self?.sendActions(for: .primaryActionTriggered)
            }
        ])

        monogram.translatesAutoresizingMaskIntoConstraints = false
        monogram.isAccessibilityElement = false
        monogram.font = .systemFont(ofSize: 16, weight: .semibold)
        monogram.layer.cornerRadius = 12
        monogram.text = initials
        monogram.textAlignment = .center
        monogram.adjustsFontSizeToFitWidth = true
        monogram.minimumScaleFactor = 0.6
        monogram.layer.cornerCurve = .continuous
        monogram.clipsToBounds = true
        logoView.translatesAutoresizingMaskIntoConstraints = false
        logoView.contentMode = .scaleAspectFit
        monogram.addSubview(logoView)

        selectionMark.translatesAutoresizingMaskIntoConstraints = false
        selectionMark.backgroundColor = WorkspaceRailColor.ink
        selectionMark.layer.cornerRadius = 1.5
        selectionMark.isUserInteractionEnabled = false
        selectionMark.isAccessibilityElement = false

        addSubview(selectionMark)
        addSubview(monogram)

        unreadBadge.translatesAutoresizingMaskIntoConstraints = false
        unreadBadge.backgroundColor = WorkspaceRailColor.paper
        unreadBadge.layer.cornerRadius = 6
        unreadBadge.isUserInteractionEnabled = false
        unreadBadge.isHidden = true
        let unreadDot = UIView()
        unreadDot.translatesAutoresizingMaskIntoConstraints = false
        unreadDot.backgroundColor = WorkspaceRailColor.accent
        unreadDot.layer.cornerRadius = 4
        unreadBadge.addSubview(unreadDot)
        addSubview(unreadBadge)

        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 50),
            monogram.centerXAnchor.constraint(equalTo: centerXAnchor),
            monogram.centerYAnchor.constraint(equalTo: centerYAnchor),
            monogram.widthAnchor.constraint(equalToConstant: 40),
            monogram.heightAnchor.constraint(equalTo: monogram.widthAnchor),
            logoView.leadingAnchor.constraint(equalTo: monogram.leadingAnchor),
            logoView.trailingAnchor.constraint(equalTo: monogram.trailingAnchor),
            logoView.topAnchor.constraint(equalTo: monogram.topAnchor),
            logoView.bottomAnchor.constraint(equalTo: monogram.bottomAnchor),
            selectionMark.leadingAnchor.constraint(equalTo: leadingAnchor),
            selectionMark.centerYAnchor.constraint(equalTo: monogram.centerYAnchor),
            selectionMark.widthAnchor.constraint(equalToConstant: 3),
            selectionMark.heightAnchor.constraint(equalToConstant: 18),
            unreadBadge.centerXAnchor.constraint(equalTo: monogram.trailingAnchor),
            unreadBadge.centerYAnchor.constraint(equalTo: monogram.topAnchor, constant: 3),
            unreadBadge.widthAnchor.constraint(equalToConstant: 12),
            unreadBadge.heightAnchor.constraint(equalTo: unreadBadge.widthAnchor),
            unreadDot.topAnchor.constraint(equalTo: unreadBadge.topAnchor, constant: 2),
            unreadDot.leadingAnchor.constraint(equalTo: unreadBadge.leadingAnchor, constant: 2),
            unreadDot.bottomAnchor.constraint(equalTo: unreadBadge.bottomAnchor, constant: -2),
            unreadDot.trailingAnchor.constraint(equalTo: unreadBadge.trailingAnchor, constant: -2),
        ])
        updateSelectionAppearance()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("Use init(item:initials:).")
    }

    override var isSelected: Bool {
        didSet { updateSelectionAppearance() }
    }

    func setLogo(_ image: UIImage?) {
        logoView.image = image
        updateSelectionAppearance()
    }

    override var isHighlighted: Bool {
        didSet { alpha = isHighlighted ? 0.65 : 1 }
    }

    func setUnreadActivityCount(_ count: Int?) {
        unreadBadge.isHidden = count == nil
        if let count {
            let items = count == 1 ? "item" : "items"
            accessibilityValue = "\(origin), \(count) unread Activity \(items)"
        } else {
            accessibilityValue = origin
        }
    }

    private func updateSelectionAppearance() {
        selectionMark.isHidden = !isSelected
        monogram.backgroundColor = isSelected ? WorkspaceRailColor.selected : WorkspaceRailColor.neutral
        monogram.textColor = logoView.image == nil ? (isSelected ? WorkspaceRailColor.ink : WorkspaceRailColor.quiet) : .clear
        accessibilityTraits = isSelected ? [.button, .selected] : [.button]
    }
}

private enum WorkspaceRailColor {
    static let paper = color(light: 0xf6f5f3, dark: 0x1a1a1b)
    static let divider = color(light: 0xe2dfdc, dark: 0x323234)
    static let neutral = color(light: 0xefeeec, dark: 0x232326)
    static let selected = color(light: 0xe9e7e4, dark: 0x303033)
    static let quiet = color(light: 0x615d57, dark: 0xb8b4bf)
    static let accent = color(light: 0x89452f, dark: 0xedb29b)
    static let ink = color(light: 0x242321, dark: 0xf1efeb)

    private static func color(light: UInt32, dark: UInt32) -> UIColor {
        UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((rgb >> 16) & 0xff) / 255,
                green: CGFloat((rgb >> 8) & 0xff) / 255,
                blue: CGFloat(rgb & 0xff) / 255,
                alpha: 1
            )
        }
    }
}
