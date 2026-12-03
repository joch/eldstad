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

    private var workspaceView: WorkspaceViewController?
    private var workspaceViews: [UUID: WorkspaceViewController] = [:]
    private var selectedID: UUID?
    private var surface = WorkspaceSurface.loading
    private var tabBarHeight: CGFloat?
    private var compactRailExpanded = UserDefaults.standard.bool(forKey: WorkspaceBrowserController.compactRailPreference)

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
        rail.isHidden = true
        refreshRail(selectedID: initialID)
        rail.onSelect = { [weak self] id in self?.show(id) }
        rail.onManage = { [weak self] in self?.closeBrowser() }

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

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateLayout()
    }

    private func updateLayout() {
        let minimumWorkspaceWidth = Self.minimumChatWidth + WorkspaceRailView.width
        let wide = surface != .list && traitCollection.userInterfaceIdiom != .phone
            && view.safeAreaLayoutGuide.layoutFrame.width >= minimumWorkspaceWidth
        let compact = surface == .list && tabBarHeight != nil
        if expandedLeading.isActive != wide {
            (wide ? compactLeading : expandedLeading).isActive = false
            (wide ? expandedLeading : compactLeading).isActive = true
        }
        let bottomInset = compact ? tabBarHeight ?? 0 : 0
        if railBottom.constant != -bottomInset {
            railBottom.constant = -bottomInset
        }
        rail.setCompact(compact)
        let showRail = wide || compact
        if rail.isHidden == showRail {
            rail.isHidden = !showRail
        }
        let showNavigation = !showRail && (surface == .unavailable || surface == .desktop)
        if showNavigation != navigationTop.isActive {
            (showNavigation ? fullTop : navigationTop).isActive = false
            (showNavigation ? navigationTop : fullTop).isActive = true
        }
        if let navigationController, navigationController.isNavigationBarHidden == showNavigation {
            navigationController.setNavigationBarHidden(!showNavigation, animated: false)
        }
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
        if cached != nil, let destination { next.openMessage(destination) }
        return true
    }

    private func makeWorkspaceView(_ workspace: WorkspaceEntry, destination: URL) -> WorkspaceViewController {
        let next = WorkspaceViewController(
            dataStore: dataStore(workspace.id),
            origin: workspace.origin,
            destination: destination,
            compactRailExpanded: compactRailExpanded
        )
        next.onToggleCompactRail = { [weak self, weak next] in
            guard let self, let next, self.workspaceView === next else { return }
            self.compactRailExpanded.toggle()
            UserDefaults.standard.set(self.compactRailExpanded, forKey: Self.compactRailPreference)
            next.setCompactRailExpanded(self.compactRailExpanded)
        }
        next.onWorkspaceState = { [weak self, weak next] surface, name, tabBarHeight in
            guard let self, let next, self.workspaceView === next else { return }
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
        next.onWorkspaceLogo = { [weak self] data in
            self?.rail.setLogo(data, for: workspace.id)
        }
        return next
    }

    @objc private func closeBrowser() {
        dismiss(animated: true)
    }
}
