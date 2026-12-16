import AuthenticationServices
import UIKit
import WebKit
import OSLog

enum WorkspaceSurface: String {
    case loading, unavailable, desktop, workspace, list, detail
}

final class WorkspaceViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private lazy var google = GoogleBrowser(controller: self)
    var onWorkspaceState: ((WorkspaceSurface, String?, CGFloat?) -> Void)?
    var onToggleRail: (() -> Void)?
    var onWorkspaceLogo: ((Data?) -> Void)?
    var onWorkspaceEntered: (() -> Void)?
    var onRelayNotificationUnavailable: (() -> Void)?

    private static let phoneWorkspaceStyles = """
        /* Keep the home-indicator inset without stacking extra space below the tabs. */
        .workspace.mobile-overview > .mobile-navigation {
            padding-bottom: max(6px, var(--safe-area-bottom, env(safe-area-inset-bottom, 0px)));
        }

        /* The Home title is the rail toggle. Keep its heading and accessible button without a separate glyph. */
        .mobile-home .section-title:has(> .eldstad-native-workspace-switcher) {
            position: relative;
            min-height: 44px;
        }
        .mobile-home .section-title > .eldstad-native-workspace-switcher {
            position: absolute;
            inset: 0;
            width: 100%;
            height: 100%;
            background: transparent;
        }
        .mobile-home .eldstad-native-workspace-switcher > span {
            display: none;
        }
        .mobile-home .eldstad-native-workspace-switcher:focus-visible {
            outline: 2px solid var(--accent, currentColor);
            outline-offset: -2px;
        }
        """

    // Older servers treat the keyboard-shortened iPad viewport as a landscape phone in both CSS and React.
    private static let legacyTabletLayoutScript = #"""
        (() => {
            const landscapePhone = "(pointer: coarse) and (orientation: landscape) and (max-height: 480px)";
            const compactWidth = "(max-width: 680px)";
            const legacyPhoneLayout = `${compactWidth}, ${landscapePhone}`;
            const matchMedia = window.matchMedia.bind(window);
            window.matchMedia = query => matchMedia(query === legacyPhoneLayout ? compactWidth : query);

            const legacyLandscape = /^(?:\(pointer:coarse\)and\(orientation:landscape\)|\(orientation:landscape\)and\(pointer:coarse\))and(?:\(max-height:480px\)|\(height<=480px\))$/;
            function updateLayoutStyles(sheet) {
                if (!sheet?.href) return;
                const url = new URL(sheet.href);
                if (url.origin !== location.origin || !/^\/assets\/index-[^/]+\.css$/.test(url.pathname)) return;
                for (const rule of sheet.cssRules) {
                    if (!(rule instanceof CSSMediaRule)) continue;
                    const queries = rule.media.mediaText.split(",");
                    const remaining = queries.filter(query => !legacyLandscape.test(query.replace(/\s/g, "")));
                    if (remaining.length !== queries.length) rule.media.mediaText = remaining.join(",") || "not all";
                }
            }
            document.addEventListener("load", event => {
                if (event.target instanceof HTMLLinkElement) updateLayoutStyles(event.target.sheet);
            }, true);
            document.addEventListener("DOMContentLoaded", () => {
                for (const sheet of document.styleSheets) updateLayoutStyles(sheet);
            }, { once: true });
        })();
        """#

    private static let macWorkspaceStyles = """
        /* Paint up to the Mac window chrome while retaining the headers' safe-area spacing. */
        .rail-column > .rail, .thread-column > .thread {
            margin-block-start: calc(-1 * var(--safe-area-top));
            padding-block-start: var(--safe-area-top);
        }
        :root[data-eldstad-workspace-surface="desktop"],
        :root[data-eldstad-workspace-surface="desktop"] body {
            overflow: hidden;
            overscroll-behavior: none;
        }
        """

    private static let attachmentPath =
        #"^/api/(?:chat/channels/[0-9a-f-]{36}/attachments|guest/files)/[0-9a-f-]{36}$"#

    private enum ContentRecovery {
        case idle
        case waiting(URL)
        case reloading(URL)
        case recovered(TimeInterval)
        case failed
    }

    private struct WorkspaceNavigation {
        let navigation: WKNavigation
        var destination: URL
        let reportToken = UUID().uuidString
        var committed = false
    }

    private static let loadTimeout = Duration.seconds(15)
    private static let recoveryLog = Logger(subsystem: "cloud.eldstad.app", category: "WorkspaceRecovery")

    private let origin: WorkspaceOrigin
    private let destination: URL
    private let webView: WKWebView
    let pushSubscription: WorkspacePushSubscription
    private var compactRailExpanded: Bool
    private var wideRail = (available: false, expanded: true)
    private var surface = WorkspaceSurface.loading
    private var workspaceName: String?
    private var tabBarHeight: CGFloat?
    private(set) var signedIn = false
    private var contentRecovery = ContentRecovery.idle
    private var lastWorkspaceURL: URL
    private var urlObservation: NSKeyValueObservation?
    private let seenNavigations = NSHashTable<WKNavigation>(options: [.weakMemory, .objectPointerPersonality])
    private var pendingNavigation: WorkspaceNavigation?
    private var navigationTimeout: Task<Void, Never>?
    private var documentToken: String?
    private var pendingRelayReference: UUID?
    private var resolvingRelayReference: UUID?
    private var activeDownload: (task: WKDownload, file: WorkspaceDownloadFile?)?
    private lazy var backGesture = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(swipeBack))

    init(workspaceID: UUID, dataStore: WKWebsiteDataStore, origin: WorkspaceOrigin, destination: URL, compactRailExpanded: Bool) {
        self.origin = origin
        let relayReference = WorkspaceOrigin.relayReference(destination.path)
        self.destination = relayReference == nil ? destination : origin.url
        self.lastWorkspaceURL = self.destination
        self.pendingRelayReference = relayReference
        self.compactRailExpanded = compactRailExpanded

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        // The server WebView has no Capacitor bridge. Observe layout and the signed-in label in an isolated world.
        let workspaceStyles: String?
        if ProcessInfo.processInfo.isEldstadRunningOnMac {
            workspaceStyles = Self.macWorkspaceStyles
        } else if UIDevice.current.userInterfaceIdiom == .phone {
            workspaceStyles = Self.phoneWorkspaceStyles
        } else if UIDevice.current.userInterfaceIdiom == .pad {
            workspaceStyles = nil
            configuration.userContentController.addUserScript(WKUserScript(
                source: Self.legacyTabletLayoutScript, injectionTime: .atDocumentStart,
                forMainFrameOnly: true, in: .page
            ))
        } else {
            workspaceStyles = nil
        }
        if let workspaceStyles {
            configuration.userContentController.addUserScript(WKUserScript(
                source: """
                    const style = document.createElement("style");
                    style.textContent = `\(workspaceStyles)`;
                    document.head.append(style);
                    """,
                injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient
            ))
        }
        configuration.userContentController.addUserScript(WKUserScript(
            source: """
                const root = document.documentElement;
                let observedTabs;
                let insetList;
                let lastReport;
                let navigationToken = null;
                let pending = false;
                let timedOut = false;
                let railExpanded = \(compactRailExpanded);
                let wideRailAvailable = false;
                let wideRailExpanded = true;
                let railTargets = [];
                let reportedLogo;
                const tabObserver = new ResizeObserver(scheduleReport);

                const switcherStyles = document.createElement("style");
                switcherStyles.textContent = `
                    .section-title:has(> .eldstad-native-workspace-switcher) {
                        display: flex;
                        align-items: center;
                    }
                    .section-title:has(> .eldstad-native-workspace-switcher) > h1 {
                        min-width: 0;
                    }
                    /* Share the account footer without reducing either control's hit area. */
                    .account:has(> .eldstad-native-rail-toggle) {
                        display: grid;
                        grid-template-columns: 44px minmax(0, 1fr);
                        align-items: center;
                        padding-inline-start: 0;
                    }
                    .account:has(> .eldstad-native-rail-toggle) .account-name {
                        min-height: 44px;
                        padding-inline-start: 0;
                        gap: 6px;
                    }
                    .eldstad-native-workspace-switcher {
                        display: grid;
                        place-items: center start;
                        flex: 0 0 44px;
                        width: 44px;
                        height: 44px;
                        padding: 0 8px;
                        border: 0;
                        border-radius: 8px;
                        color: var(--quiet, currentColor);
                        background: transparent;
                    }
                    .eldstad-native-workspace-switcher:hover {
                        color: var(--ink, currentColor);
                        background: var(--navigation-hover, var(--panel, transparent));
                    }
                    .eldstad-native-workspace-switcher span {
                        width: 8px;
                        height: 8px;
                        border: solid currentColor;
                        border-width: 0 1.5px 1.5px 0;
                        transform: translateY(-2px) rotate(45deg);
                    }
                    .eldstad-native-workspace-switcher[aria-expanded="true"] span {
                        transform: translateY(2px) rotate(-135deg);
                    }
                `;
                document.head.append(switcherStyles);
                const titleToggle = document.createElement("button");
                titleToggle.type = "button";
                titleToggle.className = "eldstad-native-workspace-switcher";
                titleToggle.setAttribute("aria-label", "Switch workspace");
                const titleArrow = document.createElement("span");
                titleArrow.setAttribute("aria-hidden", "true");
                titleToggle.append(titleArrow);

                // Keep a full-size tap target around the small handle above the tabs.
                const railToggle = document.createElement("button");
                railToggle.type = "button";
                railToggle.className = "eldstad-native-rail-toggle";
                Object.assign(railToggle.style, {
                    position: "fixed", zIndex: "3", display: "grid", placeItems: "center start",
                    flex: "none", width: "44px", height: "44px", padding: "0", border: "0", background: "transparent",
                    boxSizing: "border-box", color: "var(--accent, currentColor)"
                });
                const handle = document.createElement("span");
                handle.setAttribute("aria-hidden", "true");
                Object.assign(handle.style, {
                    display: "grid", placeItems: "center", width: "22px", height: "36px", boxSizing: "border-box",
                    background: "var(--panel)", border: "1px solid var(--divider)", borderLeft: "0",
                    borderRadius: "0 18px 18px 0"
                });
                const arrow = document.createElement("span");
                Object.assign(arrow.style, {
                    width: "7px", height: "7px", border: "solid currentColor", borderWidth: "0 1.5px 1.5px 0"
                });
                handle.append(arrow);
                railToggle.append(handle);

                document.addEventListener("click", event => {
                    if (!event.isTrusted || !railTargets.some(element => element.contains(event.target))) return;
                    sendWorkspaceState({ toggleRail: true });
                });

                function setWorkspaceRailExpanded(expanded) {
                    railExpanded = expanded;
                    scheduleReport();
                }

                function setWideWorkspaceRail(available, expanded) {
                    wideRailAvailable = available;
                    wideRailExpanded = expanded;
                    scheduleReport();
                }

                function syncRailToggle(list, tabBarHeight, account) {
                    const header = list?.querySelector(".mobile-list-header");
                    const title = header?.querySelector(".section-title > h1");
                    if (title && titleToggle.previousElementSibling !== title) title.after(titleToggle);
                    if (!title) titleToggle.remove();
                    titleToggle.setAttribute("aria-expanded", String(railExpanded));

                    if (!list && !account) {
                        railTargets = [];
                        railToggle.remove();
                        return;
                    }
                    railTargets = [
                        railToggle, title ? titleToggle : null, header?.querySelector("h1"),
                        header?.querySelector(":scope > :is(.brand-mark, .workspace-logo-image)")
                    ].filter(Boolean);
                    if (account) {
                        if (railToggle.parentElement !== account) account.prepend(railToggle);
                        railToggle.style.position = "relative";
                        railToggle.style.left = "";
                        railToggle.style.bottom = "";
                    } else {
                        if (railToggle.parentElement !== document.body) document.body.append(railToggle);
                        railToggle.style.position = "fixed";
                        const railWidth = railExpanded ? \(WorkspaceRailView.width) : 0;
                        railToggle.style.left = "calc(env(safe-area-inset-left, 0px) + " + railWidth + "px)";
                        railToggle.style.bottom = tabBarHeight + 6 + "px";
                    }
                    const expanded = account ? wideRailExpanded : railExpanded;
                    const label = expanded ? "Hide workspace rail" : "Show workspace rail";
                    railToggle.setAttribute("aria-expanded", String(expanded));
                    railToggle.setAttribute("aria-label", label);
                    railToggle.title = label;
                    arrow.style.transform = expanded ? "rotate(135deg)" : "rotate(-45deg)";
                }

                function scheduleReport() {
                    if (pending) return;
                    pending = true;
                    requestAnimationFrame(reportWorkspace);
                }

                function sendWorkspaceState(state) {
                    window.webkit.messageHandlers.workspaceState.postMessage({ ...state, navigationToken });
                }

                function setWorkspaceNavigationToken(token) {
                    if (navigationToken === token) return;
                    navigationToken = token;
                    reportedLogo = undefined;
                    reportUnchangedWorkspace();
                }

                function reportUnchangedWorkspace() {
                    lastReport = undefined;
                    reportWorkspace();
                }

                function reportLogo() {
                    // This image already loaded in the workspace's authenticated WebView.
                    const header = document.querySelector(".workspace :is(.rail-header, .mobile-list-header)");
                    if (!header) return;
                    const image = header.querySelector(":scope > img.workspace-logo-image");
                    if (!image) {
                        if (reportedLogo !== null && header.querySelector(":scope > .brand-mark")) {
                            reportedLogo = null;
                            sendWorkspaceState({ logo: null });
                        }
                        return;
                    }
                    const src = image.currentSrc;
                    if (!src || src === reportedLogo || !image.complete || !image.naturalWidth) return;
                    const url = new URL(src);
                    if (url.origin !== location.origin || !url.pathname.startsWith("/api/workspace/logo/")) return;
                    const canvas = document.createElement("canvas");
                    const scale = 96 / Math.max(image.naturalWidth, image.naturalHeight);
                    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
                    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
                    try {
                        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
                        const logo = canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
                        reportedLogo = src;
                        sendWorkspaceState({ logo });
                    } catch {
                        // Redirected or unavailable images leave the existing rail icon in place.
                    }
                }

                function reportWorkspace() {
                    pending = false;
                    // Legacy workspaces and sign-in screens still need a way back to the picker.
                    const signedIn = Boolean(document.querySelector("#root :is(.workspace, .guest-workspace)"));
                    const ready = signedIn || Boolean(document.querySelector("#root .gate :is(input, button, a[href], [role=alert])"));
                    const fallback = () => {
                        if (ready) return "unavailable";
                        const opening = document.querySelector("#root .gate [role=status]");
                        return timedOut && !opening ? "unavailable" : "loading";
                    };
                    const surface = root.dataset.eldstadWorkspaceSurface ?? fallback();
                    const dialogOpen = Boolean(document.querySelector("dialog[open]"));
                    const overview = surface === "list" && !dialogOpen
                        ? document.querySelector(".workspace.mobile-overview") : null;
                    const tabs = overview?.querySelector(":scope > .mobile-navigation") ?? null;
                    const tabBarHeight = tabs?.getBoundingClientRect().height ?? 0;
                    const list = tabBarHeight > 0 ? overview.querySelector(":scope > .mobile-list") : null;
                    const account = wideRailAvailable && surface === "desktop" && !dialogOpen
                        ? document.querySelector(".workspace .rail-column > .rail > .account") : null;
                    syncRailToggle(list, tabBarHeight, account);
                    const expandedList = railExpanded ? list : null;
                    // The native rail sits beside the list while the footer keeps the full web view width.
                    if (expandedList !== insetList) {
                        insetList?.style.removeProperty("margin-inline-start");
                        expandedList?.style.setProperty("margin-inline-start", "\(WorkspaceRailView.width)px");
                        insetList = expandedList;
                    }
                    if (tabs !== observedTabs) {
                        tabObserver.disconnect();
                        if (tabs) tabObserver.observe(tabs);
                        observedTabs = tabs;
                    }
                    const message = {
                        surface,
                        signedIn,
                        ready,
                        name: root.dataset.eldstadWorkspaceName ?? null,
                        tabBarHeight: expandedList ? tabBarHeight : null
                    };
                    const report = JSON.stringify(message);
                    if (report !== lastReport) {
                        lastReport = report;
                        sendWorkspaceState(message);
                    }
                    if (message.signedIn) reportLogo();
                }

                new MutationObserver(scheduleReport).observe(root, {
                    subtree: true, childList: true,
                    attributeFilter: ["data-eldstad-workspace-surface", "data-eldstad-workspace-name", "open"]
                });
                window.addEventListener("resize", scheduleReport);
                document.addEventListener("load", event => {
                    if (event.target instanceof HTMLImageElement && event.target.classList.contains("workspace-logo-image")) {
                        scheduleReport();
                    }
                }, true);
                setTimeout(() => { timedOut = true; scheduleReport(); }, 5000);
                reportWorkspace();
                """,
            injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient
        ))
        let webView = WKWebView(frame: .zero, configuration: configuration)
        self.webView = webView
        pushSubscription = WorkspacePushSubscription(workspaceID: workspaceID, origin: origin, webView: webView)
        super.init(nibName: nil, bundle: nil)
        configuration.userContentController.addScriptMessageHandler(google, contentWorld: .page, name: "eldstadGoogle")
        configuration.userContentController.add(WorkspaceStateObserver(controller: self),
                                                contentWorld: .defaultClient, name: "workspaceState")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("Use init(dataStore:origin:destination:).")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        webView.navigationDelegate = self
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] webView, _ in
            guard let self, let url = webView.url, self.origin.contains(url) else { return }
            self.lastWorkspaceURL = url
        }
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if ProcessInfo.processInfo.isEldstadRunningOnMac { webView.scrollView.bounces = false }
        backGesture.edges = .left
        backGesture.isEnabled = false
        webView.addGestureRecognizer(backGesture)
        webView.scrollView.panGestureRecognizer.require(toFail: backGesture)
        view.backgroundColor = .systemBackground
        view.addSubview(webView)
        // Keep the web view's top fixed while UIKit makes room for a docked keyboard or input assistant.
        let keyboard = view.keyboardLayoutGuide
        keyboard.usesBottomSafeArea = false
        let idiom = traitCollection.userInterfaceIdiom
        let followsKeyboard = idiom == .phone || (idiom == .pad && !ProcessInfo.processInfo.isEldstadRunningOnMac)
        let bottom = followsKeyboard ? keyboard.topAnchor : view.bottomAnchor
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: bottom),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        loadWorkspace(URLRequest(url: destination))
    }

    override func willMove(toParent parent: UIViewController?) {
        super.willMove(toParent: parent)
        if parent == nil {
            navigationTimeout?.cancel()
            navigationTimeout = nil
            google.cancel()
            cancelDownload()
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if isBeingDismissed || parent?.isBeingDismissed == true || navigationController?.isBeingDismissed == true {
            google.cancel()
            cancelDownload()
        }
    }

    private func loadWorkspace(_ request: URLRequest) {
        guard let url = request.url, origin.contains(url) else { return }
        guard let navigation = webView.load(request) else {
            showNavigationFailure(at: url)
            return
        }
        beginNavigation(navigation, to: url)
    }

    private func beginNavigation(_ navigation: WKNavigation, to url: URL) {
        google.cancel()
        seenNavigations.add(navigation)
        pendingNavigation = WorkspaceNavigation(navigation: navigation, destination: url)
        if documentToken == nil { showLoadingWorkspace() }
        watchWorkspaceLoad()
    }

    private func watchWorkspaceLoad() {
        navigationTimeout?.cancel()
        navigationTimeout = nil
        guard parent != nil, let pendingNavigation else { return }
        let token = pendingNavigation.reportToken
        navigationTimeout = Task { [weak self] in
            try? await Task.sleep(for: Self.loadTimeout)
            guard !Task.isCancelled, let self,
                  let active = self.pendingNavigation, active.reportToken == token else { return }
            if self.restoreProvisionalDocument() {
                self.webView.stopLoading()
            } else {
                self.showNavigationFailure(at: active.destination)
            }
        }
    }

    private func showLoadingWorkspace() {
        var loading = UIContentUnavailableConfiguration.loading()
        if case .reloading = contentRecovery {
            loading.text = "Reopening workspace…"
        } else {
            loading.text = "Opening workspace…"
        }
        contentUnavailableConfiguration = loading
        updateWorkspaceState(.loading, name: nil, tabBarHeight: nil)
    }

    private func finishNavigation() {
        pendingNavigation = nil
        navigationTimeout?.cancel()
        navigationTimeout = nil
    }

    // Before the new page commits, WebKit can leave the prior document and its drafts intact.
    @discardableResult
    private func restoreProvisionalDocument() -> Bool {
        guard pendingNavigation?.committed == false, documentToken != nil else { return false }
        finishNavigation()
        contentUnavailableConfiguration = nil
        requestWorkspaceReport()
        return true
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard let navigation, !seenNavigations.contains(navigation) else { return }
        switch contentRecovery {
        case .waiting, .reloading, .failed:
            return
        case .idle, .recovered:
            let url = webView.url.flatMap { origin.contains($0) ? $0 : nil } ?? lastWorkspaceURL
            beginNavigation(navigation, to: url)
        }
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        guard let active = pendingNavigation, active.navigation === navigation,
              let url = webView.url, origin.contains(url) else { return }
        pendingNavigation?.destination = url
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard let active = pendingNavigation, active.navigation === navigation, !active.committed else { return }
        pendingNavigation?.committed = true
        if let url = webView.url, origin.contains(url) { pendingNavigation?.destination = url }
        documentToken = nil
        pushSubscription.sessionChanged()
        signedIn = false
        showLoadingWorkspace()
        requestWorkspaceReport()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let active = pendingNavigation, active.navigation === navigation else { return }
        requestWorkspaceReport()
    }

    private func requestWorkspaceReport() {
        if let active = pendingNavigation {
            guard active.committed else { return }
            webView.callAsyncJavaScript(
                "if (typeof setWorkspaceNavigationToken === 'function') setWorkspaceNavigationToken(token);",
                arguments: ["token": active.reportToken], in: nil, in: .defaultClient, completionHandler: nil
            )
        } else if documentToken != nil {
            webView.evaluateJavaScript("reportUnchangedWorkspace()", in: nil, in: .defaultClient, completionHandler: nil)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        google.cancel()
        Self.recoveryLog.notice("Workspace web content process terminated")
        let retryURL = pendingNavigation?.destination ?? lastWorkspaceURL
        finishNavigation()
        documentToken = nil
        pushSubscription.sessionChanged()
        signedIn = false

        switch contentRecovery {
        case .idle:
            contentRecovery = .waiting(retryURL)
        case let .recovered(at) where ProcessInfo.processInfo.systemUptime - at >= 30:
            // Successful navigation alone cannot reset the retry budget if rendering keeps failing.
            contentRecovery = .waiting(retryURL)
        case .recovered, .reloading:
            showNavigationFailure(at: retryURL)
            return
        case .waiting, .failed:
            return
        }

        if parent == nil {
            showLoadingWorkspace()
        } else {
            recoverWaitingWorkspace()
        }
    }

    private func recoverWaitingWorkspace() {
        guard parent != nil, case let .waiting(url) = contentRecovery else { return }
        reloadWorkspace(at: url)
    }

    private func reloadWorkspace(at url: URL) {
        documentToken = nil
        contentRecovery = .reloading(url)
        Self.recoveryLog.notice("Retrying workspace navigation")
        if webView.url == url, let navigation = webView.reload() {
            beginNavigation(navigation, to: url)
        } else {
            loadWorkspace(URLRequest(url: url))
        }
    }

    private func showNavigationFailure(at url: URL) {
        finishNavigation()
        documentToken = nil
        pushSubscription.sessionChanged()
        signedIn = false
        let reopening: Bool
        switch contentRecovery {
        case .waiting, .reloading, .recovered: reopening = true
        case .idle, .failed: reopening = false
        }
        contentRecovery = .failed
        webView.stopLoading()
        Self.recoveryLog.notice("Workspace navigation requires a manual retry")

        var failure = UIContentUnavailableConfiguration.empty()
        failure.text = reopening ? "Couldn’t reopen workspace" : "Couldn’t open workspace"
        failure.button = .bordered()
        failure.button.title = "Retry"
        failure.buttonProperties.primaryAction = UIAction { [weak self] _ in
            self?.reloadWorkspace(at: url)
        }
        contentUnavailableConfiguration = failure
        updateWorkspaceState(.unavailable, name: nil, tabBarHeight: nil)
    }

    func resume(compactRailExpanded: Bool) {
        onWorkspaceState?(surface, workspaceName, tabBarHeight)
        if signedIn { onWorkspaceEntered?() }
        setCompactRailExpanded(compactRailExpanded)
        recoverWaitingWorkspace()
        watchWorkspaceLoad()
        requestWorkspaceReport()
        resolveRelayNotification()
    }

    func openMessage(_ destination: URL) {
        if let reference = WorkspaceOrigin.relayReference(destination.path) {
            pendingRelayReference = reference
            resolveRelayNotification()
            return
        }
        pendingRelayReference = nil
        switch contentRecovery {
        case .waiting, .reloading, .failed:
            reloadWorkspace(at: destination)
            return
        case .idle, .recovered:
            break
        }
        guard pendingNavigation == nil, signedIn, let documentToken,
              let currentURL = webView.url, origin.contains(currentURL) else {
            loadWorkspace(URLRequest(url: destination))
            return
        }
        // The signed-in web app handles message links through popstate, including its own push notifications.
        webView.callAsyncJavaScript(
            "history.pushState(null, '', path); window.dispatchEvent(new PopStateEvent('popstate'));",
            arguments: ["path": destination.path], in: nil, in: .defaultClient,
            completionHandler: { [weak self] result in
                guard case .failure = result, let self, self.pendingNavigation == nil,
                      self.documentToken == documentToken, self.webView.url == currentURL else { return }
                self.loadWorkspace(URLRequest(url: destination))
            }
        )
    }

    private func resolveRelayNotification() {
        guard signedIn, parent != nil, let reference = pendingRelayReference, resolvingRelayReference != reference else { return }
        resolvingRelayReference = reference
        Task { [weak self] in
            guard let self else { return }
            defer { if self.resolvingRelayReference == reference { self.resolvingRelayReference = nil } }
            do {
                let message = try await WorkspacePushSubscription.relayDestination(reference, in: self.webView, origin: self.origin)
                guard self.signedIn, self.parent != nil, self.pendingRelayReference == reference else { return }
                self.openMessage(message)
            } catch WorkspacePushError.signedOut {
                // Retry after this workspace signs in.
            } catch {
                guard self.parent != nil, self.pendingRelayReference == reference else { return }
                self.pendingRelayReference = nil
                self.onRelayNotificationUnavailable?()
            }
        }
    }

    func setCompactRailExpanded(_ expanded: Bool) {
        compactRailExpanded = expanded
        webView.evaluateJavaScript("setWorkspaceRailExpanded(\(expanded))", in: nil, in: .defaultClient, completionHandler: nil)
    }

    func setWideRail(available: Bool, expanded: Bool) {
        guard wideRail != (available, expanded) else { return }
        wideRail = (available, expanded)
        applyWideRail()
    }

    private func applyWideRail() {
        webView.evaluateJavaScript("setWideWorkspaceRail(\(wideRail.available), \(wideRail.expanded))",
                                   in: nil, in: .defaultClient, completionHandler: nil)
    }

    fileprivate func reportWorkspaceState(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, origin.contains(url),
              let state = message.body as? [String: Any] else { return }
        let token = state["navigationToken"] as? String
        if let active = pendingNavigation {
            guard active.committed, state["ready"] as? Bool == true,
                  let value = state["surface"] as? String, WorkspaceSurface(rawValue: value) != nil else { return }
            // Bind the current document from native code. A queued report from the last page
            // cannot complete a different navigation, even if both pages have the same URL.
            guard token == active.reportToken else {
                requestWorkspaceReport()
                return
            }
            finishNavigation()
            documentToken = token
            contentUnavailableConfiguration = nil
            if case .reloading = contentRecovery {
                contentRecovery = .recovered(ProcessInfo.processInfo.systemUptime)
                Self.recoveryLog.notice("Workspace became available after recovery")
            }
            setCompactRailExpanded(compactRailExpanded)
            applyWideRail()
        } else {
            guard let token, token == documentToken else { return }
        }
        if state["toggleRail"] as? Bool == true {
            if surface == .list || (surface == .desktop && signedIn && wideRail.available) { onToggleRail?() }
            return
        }
        if let logo = state["logo"], signedIn {
            if logo is NSNull {
                onWorkspaceLogo?(nil)
            } else if let encoded = logo as? String, encoded.utf8.count <= 64 * 1024,
                      let data = Data(base64Encoded: encoded) {
                onWorkspaceLogo?(data)
            }
            return
        }
        guard let value = state["surface"] as? String,
              let surface = WorkspaceSurface(rawValue: value) else { return }
        let nextSignedIn = state["signedIn"] as? Bool == true
        if nextSignedIn != signedIn {
            pushSubscription.sessionChanged()
            signedIn = nextSignedIn
            if signedIn {
                onWorkspaceEntered?()
                refreshPushSubscription()
                resolveRelayNotification()
            }
        }
        if !signedIn && surface == .unavailable {
            Task { [weak self] in await self?.pushSubscription.clearPreviewsAfterSignOut() }
        }
        let name = (state["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let height = (state["tabBarHeight"] as? Double).flatMap { (1...240).contains($0) ? CGFloat($0) : nil }
        updateWorkspaceState(surface, name: name.flatMap { $0.isEmpty || $0.count > 120 ? nil : $0 }, tabBarHeight: height)
    }

    private func updateWorkspaceState(_ next: WorkspaceSurface, name: String?, tabBarHeight: CGFloat?) {
        if surface != next {
            surface = next
            backGesture.isEnabled = next == .detail
        }
        workspaceName = name
        self.tabBarHeight = tabBarHeight
        onWorkspaceState?(next, name, tabBarHeight)
    }

    func refreshPushSubscription() {
        guard signedIn else { return }
        Task { [weak self] in await self?.pushSubscription.refresh() }
    }

    @objc private func swipeBack(_ gesture: UIScreenEdgePanGestureRecognizer) {
        guard gesture.state == .ended, surface == .detail,
              let url = webView.url, origin.contains(url) else { return }
        let drag = gesture.translation(in: view)
        guard drag.x >= 40, drag.x >= 1.5 * abs(drag.y) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new Event('eldstad:edge-back'))",
                                   in: nil, in: .defaultClient, completionHandler: nil)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if wantsDownload(navigationAction, url: url) {
            let isMainFrameDownload = navigationAction.sourceFrame.isMainFrame && (navigationAction.targetFrame?.isMainFrame ?? true)
            decisionHandler(isMainFrameDownload && origin.contains(url) ? .download : .cancel)
            return
        }
        guard navigationAction.targetFrame?.isMainFrame == true else {
            decisionHandler(.allow)
            return
        }
        if origin.contains(url) {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            openOutsideWorkspace(url, userFollowedLink: navigationAction.navigationType == .linkActivated)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        guard navigationResponse.isForMainFrame, let response = navigationResponse.response as? HTTPURLResponse else {
            decisionHandler(.allow)
            return
        }
        guard let url = response.url, origin.contains(url) else {
            decisionHandler(.cancel)
            return
        }
        let disposition = response.value(forHTTPHeaderField: "Content-Disposition")?.split(separator: ";", maxSplits: 1).first
        let attachment = disposition?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "attachment"
        decisionHandler(attachment ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        if navigationAction.sourceFrame.isMainFrame, navigationAction.targetFrame?.isMainFrame == true,
           let active = pendingNavigation, active.destination == navigationAction.request.url {
            restoreProvisionalDocument()
        }
        acceptDownload(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        if navigationResponse.isForMainFrame, let active = pendingNavigation, active.destination == navigationResponse.response.url {
            restoreProvisionalDocument()
        }
        acceptDownload(download)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if wantsDownload(navigationAction, url: url) {
                if navigationAction.sourceFrame.isMainFrame, origin.contains(url) {
                    webView.startDownload(using: navigationAction.request) { [weak self] download in
                        guard let self else { download.cancel(nil); return }
                        self.acceptDownload(download)
                    }
                }
            } else if origin.contains(url) {
                loadWorkspace(navigationAction.request)
            } else {
                openOutsideWorkspace(url, userFollowedLink: navigationAction.navigationType == .linkActivated)
            }
        }
        return nil
    }

    private func wantsDownload(_ action: WKNavigationAction, url: URL) -> Bool {
        if action.shouldPerformDownload { return true }
        // Start raw attachment URLs as downloads before the request can redirect. Previews keep inline navigation.
        return action.request.httpMethod == "GET" && url.path.range(of: Self.attachmentPath, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private func acceptDownload(_ download: WKDownload) {
        guard activeDownload == nil, view.window != nil, presentedViewController == nil,
              download.originalRequest?.url.map(origin.contains) != false else {
            download.cancel(nil)
            return
        }
        activeDownload = (download, nil)
        download.delegate = self
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        guard activeDownload?.task === download else { completionHandler(nil); return }
        guard let response = response as? HTTPURLResponse, let url = response.url, origin.contains(url),
              (200..<300).contains(response.statusCode),
              let file = try? WorkspaceDownloadFile(filename: suggestedFilename) else {
            activeDownload = nil
            completionHandler(nil)
            showDownloadFailure()
            return
        }
        activeDownload?.file = file
        completionHandler(file.url)
    }

    func download(
        _ download: WKDownload,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void
    ) {
        guard activeDownload?.task === download else { decisionHandler(.cancel); return }
        if response.url.map(origin.contains) == true, request.url.map(origin.contains) == true {
            decisionHandler(.allow)
        } else {
            activeDownload = nil
            decisionHandler(.cancel)
            showDownloadFailure()
        }
    }

    func download(
        _ download: WKDownload,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        completionHandler(.performDefaultHandling, nil)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let current = activeDownload, current.task === download else { return }
        activeDownload = nil
        guard let file = current.file, view.window != nil, presentedViewController == nil else { return }
        let activity = UIActivityViewController(activityItems: [file.url], applicationActivities: nil)
        activity.completionWithItemsHandler = { [file] _, _, _, _ in file.remove() }
        if let popover = activity.popoverPresentationController {
            popover.sourceView = webView
            popover.sourceRect = CGRect(x: webView.bounds.midX, y: webView.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        present(activity, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        guard activeDownload?.task === download else { return }
        activeDownload = nil
        if (error as NSError).code != NSURLErrorCancelled { showDownloadFailure() }
    }

    private func cancelDownload() {
        guard let current = activeDownload else { return }
        activeDownload = nil
        current.task.delegate = nil
        current.task.cancel { [file = current.file] _ in file?.remove() }
    }

    private func showDownloadFailure() {
        guard view.window != nil, presentedViewController == nil else { return }
        let alert = UIAlertController(
            title: "Couldn’t download the attachment", message: "Check your connection and try the download again.", preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Dismiss", style: .cancel))
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        navigationFailed(navigation, error: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        navigationFailed(navigation, error: error)
    }

    private func navigationFailed(_ navigation: WKNavigation?, error: Error) {
        guard let active = pendingNavigation, active.navigation === navigation else { return }
        // The process-termination callback owns the automatic retry budget.
        if (error as? WKError)?.code == .webContentProcessTerminated { return }
        guard restoreProvisionalDocument() else {
            showNavigationFailure(at: active.destination)
            return
        }
        let cause = error as NSError
        if cause.domain == NSURLErrorDomain && cause.code == NSURLErrorCancelled { return }
        guard view.window != nil, presentedViewController == nil else { return }
        let alert = UIAlertController(
            title: "Couldn’t open workspace", message: "Check your connection and try again.", preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Dismiss", style: .cancel))
        let destination = active.destination
        alert.addAction(UIAlertAction(title: "Retry", style: .default) { [weak self] _ in
            self?.loadWorkspace(URLRequest(url: destination))
        })
        present(alert, animated: true)
    }

    private func openOutsideWorkspace(_ url: URL, userFollowedLink: Bool) {
        guard url.scheme?.lowercased() == "https", url.user == nil, url.password == nil else { return }
        if userFollowedLink {
            UIApplication.shared.open(url)
        } else if presentedViewController == nil {
            let alert = UIAlertController(
                title: "Continue in Safari",
                message: "To sign in with an external provider, start from your workspace in Safari.",
                preferredStyle: .alert
            )
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            alert.addAction(UIAlertAction(title: "Open Workspace", style: .default) { [origin] _ in
                UIApplication.shared.open(origin.url)
            })
            present(alert, animated: true)
        }
    }
}

private final class WorkspaceDownloadFile {
    let url: URL
    private let directory: URL

    init(filename: String) throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("eldstad-download-\(UUID().uuidString)", isDirectory: true)
        url = directory.appendingPathComponent(Self.safeFilename(filename), isDirectory: false)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    }

    deinit { remove() }

    func remove() {
        try? FileManager.default.removeItem(at: directory)
    }

    private static func safeFilename(_ suggested: String) -> String {
        let component = suggested.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last ?? ""
        let invalid = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: ":"))
        let name = component.unicodeScalars.map { invalid.contains($0) ? "_" : String($0) }.joined()
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        guard !name.isEmpty else { return "attachment" }

        let suffix = (name as NSString).pathExtension
        let keepSuffix = !suffix.isEmpty && suffix.utf8.count <= 20
        let stem = keepSuffix ? (name as NSString).deletingPathExtension : name
        var remaining = 200 - (keepSuffix ? suffix.utf8.count + 1 : 0)
        let prefix = stem.prefix { character in
            remaining -= String(character).utf8.count
            return remaining >= 0
        }
        return (prefix.isEmpty ? "attachment" : String(prefix)) + (keepSuffix ? "." + suffix : "")
    }
}

private final class WorkspaceStateObserver: NSObject, WKScriptMessageHandler {
    private weak var controller: WorkspaceViewController?

    init(controller: WorkspaceViewController) {
        self.controller = controller
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        controller?.reportWorkspaceState(message)
    }
}

extension WorkspaceViewController {
    @MainActor private final class GoogleBrowser: NSObject, WKScriptMessageHandlerWithReply, ASWebAuthenticationPresentationContextProviding {
        private weak var controller: WorkspaceViewController?
        private var session: ASWebAuthenticationSession?
        private var attempt: UUID?
        private var reply: ((Any?, String?) -> Void)?

        init(controller: WorkspaceViewController) {
            self.controller = controller
        }

        func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
            controller?.viewIfLoaded?.window ?? ASPresentationAnchor()
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            guard session == nil, let controller, controller.viewIfLoaded?.window != nil,
                  message.webView === controller.webView, message.frameInfo.isMainFrame,
                  let source = message.frameInfo.request.url, controller.origin.contains(source),
                  let current = controller.webView.url, controller.origin.contains(current),
                  controller.pendingNavigation == nil,
                  let body = message.body as? [String: String],
                  let state = body["state"], WorkspaceOrigin.validGoogleToken(state),
                  let address = body["url"], let url = controller.origin.googleBrowserURL(address)
            else {
                replyHandler(["error": "failed"], nil)
                return
            }
            let id = UUID()
            let browser = ASWebAuthenticationSession(url: url, callbackURLScheme: "cloud.eldstad.app") { [weak self] url, error in
                Task { @MainActor in
                    guard let self, self.attempt == id else { return }
                    if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                        self.finish(["error": "cancelled"])
                    } else {
                        self.finish(WorkspaceOrigin.googleResult(error == nil ? url : nil, state: state))
                    }
                }
            }
            attempt = id
            session = browser
            reply = replyHandler
            browser.presentationContextProvider = self
            browser.prefersEphemeralWebBrowserSession = true
            if !browser.start() { finish(["error": "failed"]) }
        }

        func cancel() {
            guard let session else { return }
            finish(["error": "cancelled"])
            session.cancel()
        }

        private func finish(_ result: [String: String]) {
            let handler = reply
            attempt = nil
            session = nil
            reply = nil
            handler?(result, nil)
        }
    }
}
