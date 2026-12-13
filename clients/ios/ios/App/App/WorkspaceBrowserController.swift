import UIKit
import WebKit

struct WorkspaceEntry {
    let id: UUID
    let origin: WorkspaceOrigin
    var name: String
    let allowsServerName: Bool
}

final class WorkspaceBrowserController: UIViewController {
    var onWorkspaceVisit: ((UUID) -> Void)?

    // Keep enough room for the web client's channel sidebar alongside the rail.
    private static let minimumChatWidth: CGFloat = 700
    private static let compactRailPreference = "eldstad.compactWorkspaceRailExpanded"
    private static let wideRailPreference = "eldstad.wideWorkspaceRailExpanded"

    private var workspaces: [WorkspaceEntry]
    private let initialID: UUID
    private let initialDestination: URL
    private let dataStore: (UUID) -> WKWebsiteDataStore
    private let onWorkspaceName: (UUID, String) -> Void
    private let rail = WorkspaceRailView()
    private let content = UIView()
    private lazy var railBottom = rail.bottomAnchor.constraint(equalTo: view.bottomAnchor)
    private lazy var compactLeading = content.leadingAnchor.constraint(equalTo: view.leadingAnchor)
    private lazy var expandedLeading = content.leadingAnchor.constraint(equalTo: rail.trailingAnchor)
    private lazy var fullTop = content.topAnchor.constraint(equalTo: view.topAnchor)
    private lazy var navigationTop = content.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor)
    private lazy var workspacesButton = UIBarButtonItem(
        title: "Workspaces", style: .plain, target: self, action: #selector(closeBrowser)
    )
    private lazy var notificationsButton = UIBarButtonItem(
        image: UIImage(systemName: "bell"), style: .plain, target: self, action: #selector(openNotificationSettings)
    )

    private var workspaceView: WorkspaceViewController?
    private var workspaceViews: [UUID: WorkspaceViewController] = [:]
    private var selectedID: UUID?
    private var surface = WorkspaceSurface.loading
    private var tabBarHeight: CGFloat?
    private var updatingNotifications = false
    private let accountReadClient = WorkspaceAccountReadClient()
    private var workspaceReadPolling: Task<Void, Never>?
    private var compactRailExpanded = UserDefaults.standard.bool(forKey: WorkspaceBrowserController.compactRailPreference)
    private var wideRailExpanded = UserDefaults.standard.object(forKey: WorkspaceBrowserController.wideRailPreference) as? Bool ?? true

    init(
        workspaces: [WorkspaceEntry],
        selectedID: UUID,
        destination: URL,
        dataStore: @escaping (UUID) -> WKWebsiteDataStore,
        onWorkspaceName: @escaping (UUID, String) -> Void
    ) {
        self.workspaces = workspaces
        self.initialID = selectedID
        self.initialDestination = destination
        self.dataStore = dataStore
        self.onWorkspaceName = onWorkspaceName
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("Use the workspace browser initializer.")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationItem.leftBarButtonItem = workspacesButton
        navigationItem.rightBarButtonItem = notificationsButton
        notificationsButton.accessibilityLabel = "Workspace notifications"
        rail.isHidden = true
        refreshRail(selectedID: initialID)
        rail.onSelect = { [weak self] id in self?.show(id) }
        rail.onManage = { [weak self] in self?.closeBrowser() }
        rail.onNotifications = { [weak self] in self?.openNotificationSettings() }
        let notifications = NotificationCenter.default
        notifications.addObserver(self, selector: #selector(refreshPushSubscriptions),
                                  name: UIApplication.didBecomeActiveNotification, object: nil)
        notifications.addObserver(self, selector: #selector(refreshPushSubscriptions),
                                  name: WorkspacePushDevice.tokenChanged, object: nil)
        notifications.addObserver(self, selector: #selector(stopWorkspaceReadPolling),
                                  name: UIApplication.willResignActiveNotification, object: nil)

        rail.translatesAutoresizingMaskIntoConstraints = false
        content.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(content)
        view.addSubview(rail)
        let safeArea = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            rail.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            rail.topAnchor.constraint(equalTo: view.topAnchor),
            railBottom,
            rail.trailingAnchor.constraint(equalTo: safeArea.leadingAnchor, constant: WorkspaceRailView.width),
            compactLeading,
            fullTop,
            content.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            content.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        show(initialID, destination: initialDestination)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        updateWorkspaceReadPolling()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopWorkspaceReadPolling()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateLayout()
    }

    private func updateLayout() {
        let minimumWorkspaceWidth = Self.minimumChatWidth + WorkspaceRailView.width
        let wide = surface != .list && traitCollection.userInterfaceIdiom != .phone
            && view.safeAreaLayoutGuide.layoutFrame.width >= minimumWorkspaceWidth
        let compact = surface == .list && tabBarHeight != nil
        let showWideRail = wide && wideRailExpanded
        if expandedLeading.isActive != showWideRail {
            (showWideRail ? compactLeading : expandedLeading).isActive = false
            (showWideRail ? expandedLeading : compactLeading).isActive = true
        }
        let bottomInset = compact ? tabBarHeight ?? 0 : 0
        if railBottom.constant != -bottomInset {
            railBottom.constant = -bottomInset
        }
        rail.setCompact(compact)
        let showRail = showWideRail || compact
        if rail.isHidden == showRail {
            rail.isHidden = !showRail
            if showRail {
                stopWorkspaceReadPolling()
                updateWorkspaceReadPolling()
            }
        }
        // A wide desktop can restore its rail with the handle in the channel sidebar.
        let showNavigation = !showRail && (surface == .unavailable || (surface == .desktop && !wide))
        if showNavigation != navigationTop.isActive {
            (showNavigation ? fullTop : navigationTop).isActive = false
            (showNavigation ? navigationTop : fullTop).isActive = true
        }
        if let navigationController, navigationController.isNavigationBarHidden == showNavigation {
            navigationController.setNavigationBarHidden(!showNavigation, animated: false)
        }
        workspaceView?.setWideRail(available: wide && surface == .desktop, expanded: wideRailExpanded)
    }

    private func refreshRail(selectedID: UUID) {
        rail.setWorkspaces(workspaces.map {
            WorkspaceRailView.Item(id: $0.id, name: $0.name, origin: $0.origin.url.absoluteString)
        }, selectedID: selectedID)
    }

    @discardableResult
    func show(_ id: UUID, destination: URL? = nil) -> Bool {
        guard let workspace = workspaces.first(where: { $0.id == id }),
              destination.map(workspace.origin.contains) ?? true else { return false }
        if selectedID == id {
            if let destination { workspaceView?.openMessage(destination) }
            return true
        }

        let cached = workspaceViews[id]
        let next = cached ?? makeWorkspaceView(workspace, destination: destination ?? workspace.origin.url)
        // Detach inactive views, keeping their WebViews and in-memory drafts until the browser closes.
        if let workspaceView {
            workspaceView.willMove(toParent: nil)
            workspaceView.view.removeFromSuperview()
            workspaceView.removeFromParent()
        }
        workspaceViews[id] = next
        workspaceView = next
        selectedID = workspace.id
        title = workspace.name
        rail.select(workspace.id)

        addChild(next)
        next.view.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(next.view)
        NSLayoutConstraint.activate([
            next.view.topAnchor.constraint(equalTo: content.topAnchor),
            next.view.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            next.view.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            next.view.trailingAnchor.constraint(equalTo: content.trailingAnchor),
        ])
        next.didMove(toParent: self)
        next.resume(compactRailExpanded: compactRailExpanded)
        next.refreshPushSubscription()
        if cached != nil, let destination { next.openMessage(destination) }
        return true
    }

    private func makeWorkspaceView(_ workspace: WorkspaceEntry, destination: URL) -> WorkspaceViewController {
        let next = WorkspaceViewController(
            workspaceID: workspace.id,
            dataStore: dataStore(workspace.id),
            origin: workspace.origin,
            destination: destination,
            compactRailExpanded: compactRailExpanded
        )
        next.onToggleRail = { [weak self, weak next] in
            guard let self, let next, self.workspaceView === next else { return }
            if self.surface == .desktop {
                self.wideRailExpanded.toggle()
                UserDefaults.standard.set(self.wideRailExpanded, forKey: Self.wideRailPreference)
                self.updateLayout()
            } else {
                self.compactRailExpanded.toggle()
                UserDefaults.standard.set(self.compactRailExpanded, forKey: Self.compactRailPreference)
                next.setCompactRailExpanded(self.compactRailExpanded)
            }
        }
        next.onWorkspaceState = { [weak self, weak next] surface, name, tabBarHeight in
            guard let self, let next else { return }
            if surface == .unavailable && !next.signedIn {
                self.rail.setUnreadActivityCount(nil, for: workspace.id)
            }
            guard self.workspaceView === next else { return }
            self.surface = surface
            self.tabBarHeight = tabBarHeight
            self.updateLayout()
            if let name, let index = self.workspaces.firstIndex(where: { $0.id == workspace.id }),
               self.workspaces[index].allowsServerName, self.workspaces[index].name != name {
                self.workspaces[index].name = name
                self.title = name
                self.refreshRail(selectedID: workspace.id)
                self.onWorkspaceName(workspace.id, name)
            }
        }
        next.onWorkspaceEntered = { [weak self, weak next] in
            guard let self, let next, self.workspaceView === next else { return }
            self.onWorkspaceVisit?(workspace.id)
        }
        next.onRelayNotificationUnavailable = { [weak self, weak next] in
            guard let self, let next, self.workspaceView === next else { return }
            self.showNotificationMessage("This notification’s message is unavailable. You can still browse the workspace.")
        }
        next.onWorkspaceLogo = { [weak self] data in
            self?.rail.setLogo(data, for: workspace.id)
        }
        return next
    }

    @objc private func refreshPushSubscriptions() {
        for workspace in workspaceViews.values { workspace.refreshPushSubscription() }
        updateWorkspaceReadPolling()
    }

    private func updateWorkspaceReadPolling() {
        guard viewIfLoaded?.window != nil, UIApplication.shared.applicationState == .active else {
            stopWorkspaceReadPolling()
            return
        }
        guard workspaceReadPolling == nil else { return }
        workspaceReadPolling = Task { [weak self] in
            while !Task.isCancelled {
                guard await self?.reconcileWorkspaceReads() != nil else { return }
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
            }
        }
    }

    @objc private func stopWorkspaceReadPolling() {
        workspaceReadPolling?.cancel()
        workspaceReadPolling = nil
    }

    private func reconcileWorkspaceReads() async {
        let showBadges = !rail.isHidden
        let notices = await WorkspaceNotificationCleanup.deliveredNotices()
        guard showBadges || !notices.isEmpty else { return }
        // Read only saved stores that already exist. Never open an inactive workspace's WebView.
        let storedIDs = Set(await WKWebsiteDataStore.allDataStoreIdentifiers)
        guard !Task.isCancelled else { return }
        if showBadges {
            for workspace in workspaces where !storedIDs.contains(workspace.id) {
                rail.setUnreadActivityCount(nil, for: workspace.id)
            }
        }
        let existing = workspaces.filter { storedIDs.contains($0.id) }
        for offset in stride(from: 0, to: existing.count, by: 4) {
            guard !Task.isCancelled else { return }
            await withTaskGroup(of: Void.self) { group in
                for workspace in existing.dropFirst(offset).prefix(4) {
                    let matching = notices.filter { $0.matches(workspace) }
                    guard showBadges || !matching.isEmpty else { continue }
                    let store = dataStore(workspace.id)
                    group.addTask { @MainActor in
                        if showBadges {
                            let count = await self.accountReadClient.unreadCount(origin: workspace.origin, store: store)
                            if !Task.isCancelled { self.rail.setUnreadActivityCount(count, for: workspace.id) }
                        }
                        await WorkspaceNotificationCleanup.dismissReadNotices(matching, origin: workspace.origin, store: store,
                                                                             client: self.accountReadClient)
                    }
                }
            }
        }
    }

    @objc private func openNotificationSettings() {
        guard !updatingNotifications, presentedViewController == nil, let workspace = workspaceView else { return }
        guard workspace.signedIn else {
            showNotificationError(WorkspacePushError.signedOut)
            return
        }
        updatingNotifications = true
        let name = title ?? "this workspace"
        Task { [weak self] in
            do {
                let preferences = try await workspace.pushSubscription.alerts()
                let enabled = preferences.enabled
                let blocked = enabled ? !(await WorkspacePushDevice.shared.notificationsAllowed()) : false
                guard let self else { return }
                self.updatingNotifications = false
                guard self.workspaceView === workspace, self.view.window != nil,
                      self.presentedViewController == nil else { return }
                var message: String
                if blocked {
                    message = "Push is on for \(name), but your device is blocking alerts. Allow Eldstad notifications in system settings."
                } else if preferences.requiresVerification {
                    message = "Keep Eldstad open while you verify this device again for \(name)."
                } else if enabled {
                    let previews = preferences.previewsEnabled ? " Message previews are on." : ""
                    message = "Push is on for \(name) on this device.\(previews)\n\nFor channel alerts, open Channel details → Notifications. All messages includes webhook posts."
                } else {
                    let verification = preferences.usesRelay ? " Keep Eldstad open while this device is verified." : ""
                    message = "Push is off for \(name) on this device. Allow notifications for Eldstad if prompted.\(verification)"
                }
                let sound = NotificationSound.current
                if let sound {
                    message += "\n\nSound for all workspaces on this device: " + (sound == .ember ? "Ember" : "System")
                }
                let alert = UIAlertController(title: "Push notifications", message: message, preferredStyle: .alert)
                if let sound {
                    let next: NotificationSound = sound == .ember ? .system : .ember
                    let title = next == .system ? "Use system sound" : "Use Ember chime"
                    alert.addAction(UIAlertAction(title: title, style: .default) { [weak self] _ in
                        if !next.save() {
                            self?.showNotificationMessage("Couldn’t change the notification sound. Please try again.")
                        }
                    })
                }
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
                if blocked { self.addOpenSettingsAction(to: alert) }
                if enabled && !preferences.requiresVerification &&
                    (preferences.previewsEnabled || (preferences.previewsAvailable && !blocked)) {
                    let showPreviews = !preferences.previewsEnabled
                    alert.addAction(UIAlertAction(title: showPreviews ? "Show message previews" : "Hide message previews", style: .default) { [weak self] _ in
                        self?.updateNotifications(for: workspace, message: showPreviews ? "Message previews are on for this workspace."
                                                  : "Message previews are off for this workspace.") { subscription in
                            try await subscription.setPreviewsEnabled(showPreviews)
                        }
                    })
                }
                if preferences.requiresVerification && !blocked {
                    alert.addAction(UIAlertAction(title: "Verify again", style: .default) { [weak self] _ in
                        self?.updateNotifications(for: workspace, message: "Notifications are on for this workspace.") { subscription in
                            try await subscription.setEnabled(true)
                        }
                    })
                }
                alert.addAction(UIAlertAction(title: enabled ? "Turn off push" : "Turn on push", style: .default) { [weak self] _ in
                    self?.updateNotifications(for: workspace, message: enabled ? "Notifications are off for this workspace."
                                              : "Notifications are on for this workspace.") { subscription in
                        try await subscription.setEnabled(!enabled)
                    }
                })
                self.present(alert, animated: true)
            } catch {
                self?.updatingNotifications = false
                if self?.workspaceView === workspace { self?.showNotificationError(error) }
            }
        }
    }

    private func updateNotifications(for workspace: WorkspaceViewController, message: String,
                                     operation: @escaping (WorkspacePushSubscription) async throws -> Void) {
        updatingNotifications = true
        Task { [weak self] in
            defer { self?.updatingNotifications = false }
            do {
                try await operation(workspace.pushSubscription)
                if self?.workspaceView === workspace {
                    self?.showNotificationMessage(message)
                }
            } catch {
                if self?.workspaceView === workspace { self?.showNotificationError(error) }
            }
        }
    }

    private func showNotificationError(_ error: Error) {
        let message = (error as? WorkspacePushError)?.errorDescription ?? WorkspacePushError.connection.errorDescription
        let permissionDenied = (error as? WorkspacePushError) == .permission
        showNotificationMessage(message ?? "", offerSettings: permissionDenied)
    }

    private func showNotificationMessage(_ message: String, offerSettings: Bool = false) {
        guard view.window != nil, presentedViewController == nil else { return }
        let alert = UIAlertController(title: "Push notifications", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .cancel))
        if offerSettings { addOpenSettingsAction(to: alert) }
        present(alert, animated: true)
    }

    private func addOpenSettingsAction(to alert: UIAlertController) {
        guard let settings = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
        alert.addAction(UIAlertAction(title: "Open Settings", style: .default) { _ in
            UIApplication.shared.open(settings)
        })
    }

    @objc private func closeBrowser() {
        dismiss(animated: true)
    }
}
