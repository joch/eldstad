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
    static var usesPhoneControls: Bool {
        UIDevice.current.userInterfaceIdiom == .phone && !ProcessInfo.processInfo.isEldstadRunningOnMac
    }
    fileprivate static let captionFont = UIFont.systemFont(ofSize: 10, weight: .semibold)

    var onSelect: ((UUID) -> Void)?
    var onManage: (() -> Void)?
    var onNotifications: (() -> Void)?

    private lazy var notifications = Self.footerButton(title: Self.usesPhoneControls ? nil : "Alerts",
        icon: "bell", accessibilityLabel: "Workspace notifications") { [weak self] in
        self?.onNotifications?()
    }
    private let notificationBadge = UIView()
    private let scrollView = UIScrollView()
    private let stack = UIStackView()
    private var items: [Item] = []
    private var buttons: [UUID: WorkspaceRailButton] = [:]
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
        stack.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 8, leading: 6, bottom: 8, trailing: 6)

        let trailingDivider = makeDivider()
        let footerDivider = makeDivider()
        addSubview(scrollView)
        scrollView.addSubview(stack)
        addSubview(trailingDivider)
        addSubview(footerDivider)
        addSubview(notifications)

        let safeArea = safeAreaLayoutGuide
        let dividerTop = ProcessInfo.processInfo.isEldstadRunningOnMac ? safeArea.topAnchor : scrollView.topAnchor
        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: safeArea.topAnchor, constant: 8),
            scrollView.leadingAnchor.constraint(equalTo: safeArea.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: trailingDivider.leadingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: footerDivider.topAnchor),

            stack.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
            stack.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor),

            trailingDivider.topAnchor.constraint(equalTo: dividerTop),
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
        if Self.usesPhoneControls {
            notifications.bottomAnchor.constraint(equalTo: safeArea.bottomAnchor, constant: -7).isActive = true
            notificationBadge.translatesAutoresizingMaskIntoConstraints = false
            notificationBadge.backgroundColor = WorkspaceRailColor.accent
            notificationBadge.layer.cornerRadius = 3
            notificationBadge.isUserInteractionEnabled = false
            notificationBadge.isHidden = true
            notifications.addSubview(notificationBadge)
            NSLayoutConstraint.activate([
                notificationBadge.centerXAnchor.constraint(equalTo: notifications.centerXAnchor, constant: 9),
                notificationBadge.centerYAnchor.constraint(equalTo: notifications.centerYAnchor, constant: -7),
                notificationBadge.widthAnchor.constraint(equalToConstant: 6),
                notificationBadge.heightAnchor.constraint(equalTo: notificationBadge.widthAnchor),
            ])
        } else {
            let manage = Self.footerButton(title: "Manage", icon: "plus", accessibilityLabel: "Manage workspaces") { [weak self] in
                self?.onManage?()
            }
            addSubview(manage)
            NSLayoutConstraint.activate([
                notifications.bottomAnchor.constraint(equalTo: manage.topAnchor),
                manage.leadingAnchor.constraint(equalTo: notifications.leadingAnchor),
                manage.trailingAnchor.constraint(equalTo: notifications.trailingAnchor),
                manage.bottomAnchor.constraint(equalTo: safeArea.bottomAnchor, constant: -7),
                manage.heightAnchor.constraint(equalToConstant: 44),
            ])
        }
    }

    private static func footerButton(title: String?, icon: String, accessibilityLabel: String,
                                     action: @escaping () -> Void) -> UIButton {
        let symbol = UIImage(systemName: icon, withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .semibold))
        let imageView = UIImageView(image: symbol?.withRenderingMode(.alwaysTemplate))
        imageView.tintColor = WorkspaceRailColor.quiet

        let content = UIStackView(arrangedSubviews: [imageView])
        if let title {
            let label = UILabel()
            label.text = title
            label.font = captionFont
            label.textColor = WorkspaceRailColor.quiet
            label.textAlignment = .center
            content.addArrangedSubview(label)
        }
        content.axis = .vertical
        content.alignment = .center
        content.spacing = 3
        content.isUserInteractionEnabled = false
        content.accessibilityElementsHidden = true
        content.translatesAutoresizingMaskIntoConstraints = false

        let button = UIButton(configuration: .plain(), primaryAction: UIAction { _ in action() })
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = accessibilityLabel
        button.isPointerInteractionEnabled = true
        button.configurationUpdateHandler = { [weak content] button in
            content?.alpha = button.isHighlighted ? 0.65 : 1
        }
        button.addSubview(content)
        NSLayoutConstraint.activate([
            content.centerXAnchor.constraint(equalTo: button.centerXAnchor),
            content.centerYAnchor.constraint(equalTo: button.centerYAnchor),
            content.leadingAnchor.constraint(greaterThanOrEqualTo: button.leadingAnchor),
            content.trailingAnchor.constraint(lessThanOrEqualTo: button.trailingAnchor),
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
        stack.directionalLayoutMargins.top = compact ? 3 : 8
        for button in buttons.values { button.setCompact(compact) }
        shouldRevealSelection = true
        setNeedsLayout()
    }

    func setWorkspaces(_ items: [Item], selectedID: UUID) {
        if self.items != items {
            self.items = items
            stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
            buttons.removeAll(keepingCapacity: true)
            self.selectedID = nil

            for item in items {
                let button = WorkspaceRailButton(item: item, compact: compact)
                button.setLogo(WorkspaceRailLogos.image(for: item.id))
                button.addAction(UIAction { [weak self] _ in self?.onSelect?(item.id) }, for: .primaryActionTriggered)
                stack.addArrangedSubview(button)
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

    func setHasNotifications(_ hasNotifications: Bool) {
        guard Self.usesPhoneControls else { return }
        notificationBadge.isHidden = !hasNotifications
        notifications.accessibilityValue = hasNotifications ? "New notifications" : nil
    }

    func select(_ id: UUID) {
        guard selectedID != id, let button = buttons[id] else { return }
        if let selectedID {
            buttons[selectedID]?.isSelected = false
            buttons[selectedID]?.setWorkspaceMenu(nil)
        }
        selectedID = id
        button.isSelected = true
        if Self.usesPhoneControls {
            let choices = items.map { item in
                UIAction(title: item.name, state: item.id == id ? .on : .off) { [weak self] _ in
                    self?.onSelect?(item.id)
                }
            }
            let manage = UIAction(title: "Manage workspaces") { [weak self] _ in
                self?.onManage?()
            }
            button.setWorkspaceMenu(UIMenu(title: "Workspaces", children: [
                UIMenu(options: .displayInline, children: choices), manage,
            ]))
        }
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
    private let name: String
    private let menuIndicator = UIImageView(image: UIImage(systemName: "chevron.down",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 8, weight: .semibold)))
    private let monogram = UILabel()
    private let logoView = UIImageView()
    private let caption = UILabel()
    private let selectionMark = UIView()
    private lazy var minimumHeight = heightAnchor.constraint(greaterThanOrEqualToConstant: 62)
    private lazy var monogramWidth = monogram.widthAnchor.constraint(equalToConstant: 36)

    init(item: WorkspaceRailView.Item, compact: Bool) {
        name = item.name
        super.init(frame: .zero)
        isPointerInteractionEnabled = true
        isAccessibilityElement = true
        accessibilityLabel = "Switch to \(item.name)"
        accessibilityValue = item.origin

        monogram.text = item.name.split(whereSeparator: \.isWhitespace).prefix(2).compactMap(\.first)
            .map(String.init).joined().localizedUppercase
        monogram.textAlignment = .center
        monogram.adjustsFontSizeToFitWidth = true
        monogram.minimumScaleFactor = 0.6
        monogram.layer.cornerCurve = .continuous
        monogram.clipsToBounds = true
        logoView.translatesAutoresizingMaskIntoConstraints = false
        logoView.contentMode = .scaleAspectFit
        monogram.addSubview(logoView)

        caption.text = item.name
        caption.textAlignment = .center
        caption.font = WorkspaceRailView.captionFont
        caption.lineBreakMode = .byTruncatingTail

        selectionMark.translatesAutoresizingMaskIntoConstraints = false
        selectionMark.backgroundColor = WorkspaceRailColor.ink
        selectionMark.layer.cornerRadius = 1.5
        selectionMark.isUserInteractionEnabled = false
        selectionMark.isAccessibilityElement = false

        let labels = UIStackView(arrangedSubviews: [monogram, caption])
        labels.translatesAutoresizingMaskIntoConstraints = false
        labels.axis = .vertical
        labels.alignment = .center
        labels.spacing = 4
        labels.isUserInteractionEnabled = false
        labels.accessibilityElementsHidden = true
        addSubview(selectionMark)
        addSubview(labels)
        if WorkspaceRailView.usesPhoneControls {
            menuIndicator.translatesAutoresizingMaskIntoConstraints = false
            menuIndicator.backgroundColor = WorkspaceRailColor.paper
            menuIndicator.tintColor = WorkspaceRailColor.quiet
            menuIndicator.contentMode = .center
            menuIndicator.layer.cornerRadius = 7
            menuIndicator.isHidden = true
            addSubview(menuIndicator)
            NSLayoutConstraint.activate([
                menuIndicator.trailingAnchor.constraint(equalTo: monogram.trailingAnchor, constant: 4),
                menuIndicator.bottomAnchor.constraint(equalTo: monogram.bottomAnchor, constant: 4),
                menuIndicator.widthAnchor.constraint(equalToConstant: 14),
                menuIndicator.heightAnchor.constraint(equalTo: menuIndicator.widthAnchor),
            ])
        }

        setCompact(compact)
        NSLayoutConstraint.activate([
            minimumHeight,
            labels.topAnchor.constraint(equalTo: topAnchor, constant: 5),
            labels.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 5),
            labels.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -5),
            labels.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -5),
            monogramWidth,
            monogram.heightAnchor.constraint(equalTo: monogram.widthAnchor),
            logoView.leadingAnchor.constraint(equalTo: monogram.leadingAnchor),
            logoView.trailingAnchor.constraint(equalTo: monogram.trailingAnchor),
            logoView.topAnchor.constraint(equalTo: monogram.topAnchor),
            logoView.bottomAnchor.constraint(equalTo: monogram.bottomAnchor),
            caption.widthAnchor.constraint(equalTo: labels.widthAnchor),
            selectionMark.leadingAnchor.constraint(equalTo: leadingAnchor),
            selectionMark.centerYAnchor.constraint(equalTo: monogram.centerYAnchor),
            selectionMark.widthAnchor.constraint(equalToConstant: 3),
            selectionMark.heightAnchor.constraint(equalToConstant: 18),
        ])
        updateSelectionAppearance()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("Use init(item:compact:).")
    }

    func setCompact(_ compact: Bool) {
        caption.isHidden = compact
        minimumHeight.constant = compact ? 50 : 62
        monogramWidth.constant = compact ? 40 : 36
        monogram.font = .systemFont(ofSize: compact ? 16 : 15, weight: .semibold)
        monogram.layer.cornerRadius = compact ? 12 : 10
    }

    func setWorkspaceMenu(_ workspaceMenu: UIMenu?) {
        menu = workspaceMenu
        showsMenuAsPrimaryAction = workspaceMenu != nil
        menuIndicator.isHidden = workspaceMenu == nil
        accessibilityLabel = workspaceMenu == nil ? "Switch to \(name)" : "\(name), workspace menu"
        accessibilityIdentifier = workspaceMenu == nil ? nil : "workspace-menu"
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

    private func updateSelectionAppearance() {
        selectionMark.isHidden = !isSelected
        monogram.backgroundColor = isSelected ? WorkspaceRailColor.selected : WorkspaceRailColor.neutral
        monogram.textColor = logoView.image == nil ? (isSelected ? WorkspaceRailColor.ink : WorkspaceRailColor.quiet) : .clear
        caption.textColor = isSelected ? WorkspaceRailColor.ink : WorkspaceRailColor.quiet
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
