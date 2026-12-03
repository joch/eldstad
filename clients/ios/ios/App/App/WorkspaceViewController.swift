import UIKit
import WebKit

enum WorkspaceSurface: String {
    case loading, unavailable, desktop, workspace, list, detail
}

final class WorkspaceViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    var onWorkspaceState: ((WorkspaceSurface, String?, CGFloat?) -> Void)?
    var onToggleCompactRail: (() -> Void)?
    var onWorkspaceLogo: ((Data?) -> Void)?
    var onWorkspaceEntered: (() -> Void)?

    private static let macWorkspaceStyles = """
        :root { font-size: 18px; }
        :root[data-eldstad-workspace-surface="desktop"],
        :root[data-eldstad-workspace-surface="desktop"] body {
            overflow: hidden;
            overscroll-behavior: none;
        }
        .rail-workspace-name { font-size: 19px; }
        .rail :is(.channel-entry, .account-name) { font-size: 16px; }
        .channel-nav h2, .day-divider, .unread-line, .message-byline time, .thread-reply-time { font-size: 14px; }
        .message-byline strong { font-size: 17px; }
        .composer :is(textarea, .reference-preview), .message-editor :is(textarea, .reference-preview) {
            font-size: 18px;
        }
        """

    private let origin: WorkspaceOrigin
    private let destination: URL
    private let webView: WKWebView
    private var compactRailExpanded: Bool
    private var surface = WorkspaceSurface.loading
    private var signedIn = false
    private lazy var backGesture = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(swipeBack))

    init(dataStore: WKWebsiteDataStore, origin: WorkspaceOrigin, destination: URL, compactRailExpanded: Bool) {
        self.origin = origin
        self.destination = destination
        self.compactRailExpanded = compactRailExpanded

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        // The server WebView has no Capacitor bridge. Observe layout and the signed-in label in an isolated world.
        if ProcessInfo.processInfo.isiOSAppOnMac {
            configuration.userContentController.addUserScript(WKUserScript(
                source: """
                    const macStyles = document.createElement("style");
                    macStyles.textContent = `\(Self.macWorkspaceStyles)`;
                    document.head.append(macStyles);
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
                let pending = false;
                let timedOut = false;
                let railExpanded = \(compactRailExpanded);
                let railTargets = [];
                let reportedLogo;
                const tabObserver = new ResizeObserver(scheduleReport);

                // Keep a full-size tap target around the small handle above the tabs.
                const railToggle = document.createElement("button");
                railToggle.type = "button";
                Object.assign(railToggle.style, {
                    position: "fixed", zIndex: "3", display: "grid", placeItems: "center start",
                    width: "44px", height: "44px", padding: "0", border: "0", background: "transparent",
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
                    window.webkit.messageHandlers.workspaceState.postMessage({ toggleRail: true });
                });

                function setWorkspaceRailExpanded(expanded) {
                    railExpanded = expanded;
                    scheduleReport();
                }

                function syncRailToggle(list, tabBarHeight) {
                    if (!list) {
                        railTargets = [];
                        railToggle.remove();
                        return;
                    }
                    const header = list.querySelector(".mobile-list-header");
                    railTargets = [
                        railToggle, header?.querySelector("h1"),
                        header?.querySelector(":scope > :is(.brand-mark, .workspace-logo-image)")
                    ].filter(Boolean);
                    if (!railToggle.isConnected) document.body.append(railToggle);
                    const railWidth = railExpanded ? \(WorkspaceRailView.width) : 0;
                    railToggle.style.left = "calc(env(safe-area-inset-left, 0px) + " + railWidth + "px)";
                    railToggle.style.bottom = tabBarHeight + 6 + "px";
                    railToggle.setAttribute("aria-expanded", String(railExpanded));
                    railToggle.setAttribute("aria-label", railExpanded ? "Hide workspace rail" : "Show workspace rail");
                    arrow.style.transform = railExpanded ? "rotate(135deg)" : "rotate(-45deg)";
                }

                function scheduleReport() {
                    if (pending) return;
                    pending = true;
                    requestAnimationFrame(reportWorkspace);
                }

                function reportLogo() {
                    // This image already loaded in the workspace's authenticated WebView.
                    const header = document.querySelector(".workspace :is(.rail-header, .mobile-list-header)");
                    if (!header) return;
                    const image = header.querySelector(":scope > img.workspace-logo-image");
                    if (!image) {
                        if (reportedLogo !== null && header.querySelector(":scope > .brand-mark")) {
                            reportedLogo = null;
                            window.webkit.messageHandlers.workspaceState.postMessage({ logo: null });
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
                        window.webkit.messageHandlers.workspaceState.postMessage({ logo });
                    } catch {
                        // Redirected or unavailable images leave the existing rail icon in place.
                    }
                }

                function reportWorkspace() {
                    pending = false;
                    // Legacy workspaces and sign-in screens still need a way back to the picker.
                    const fallback = () => {
                        if (document.querySelector(
                            "#root :is(.workspace, .guest-workspace), #root .gate :is(input, button, [role=alert])"
                        )) return "unavailable";
                        const opening = document.querySelector("#root .gate [role=status]");
                        return timedOut && !opening ? "unavailable" : "loading";
                    };
                    const surface = root.dataset.eldstadWorkspaceSurface ?? fallback();
                    const overview = surface === "list" && !document.querySelector("dialog[open]")
                        ? document.querySelector(".workspace.mobile-overview") : null;
                    const tabs = overview?.querySelector(":scope > .mobile-navigation") ?? null;
                    const tabBarHeight = tabs?.getBoundingClientRect().height ?? 0;
                    const list = tabBarHeight > 0 ? overview.querySelector(":scope > .mobile-list") : null;
                    syncRailToggle(list, tabBarHeight);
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
                        signedIn: Boolean(document.querySelector("#root :is(.workspace, .guest-workspace)")),
                        name: root.dataset.eldstadWorkspaceName ?? null,
                        tabBarHeight: expandedList ? tabBarHeight : null
                    };
                    const report = JSON.stringify(message);
                    if (report !== lastReport) {
                        lastReport = report;
                        window.webkit.messageHandlers.workspaceState.postMessage(message);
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
        self.webView = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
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
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if ProcessInfo.processInfo.isiOSAppOnMac { webView.scrollView.bounces = false }
        backGesture.edges = .left
        backGesture.isEnabled = false
        webView.addGestureRecognizer(backGesture)
        webView.scrollView.panGestureRecognizer.require(toFail: backGesture)
        view.backgroundColor = .systemBackground
        view.addSubview(webView)
        // Resize the phone's web view for a docked keyboard while keeping the resting view edge to edge.
        let keyboard = view.keyboardLayoutGuide
        keyboard.usesBottomSafeArea = false
        let bottom = traitCollection.userInterfaceIdiom == .phone ? keyboard.topAnchor : view.bottomAnchor
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: bottom),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        webView.load(URLRequest(url: destination))
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        signedIn = false
        updateWorkspaceState(.loading, name: nil, tabBarHeight: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        setCompactRailExpanded(compactRailExpanded)
    }

    func setCompactRailExpanded(_ expanded: Bool) {
        compactRailExpanded = expanded
        webView.evaluateJavaScript("setWorkspaceRailExpanded(\(expanded))", in: nil, in: .defaultClient, completionHandler: nil)
    }

    fileprivate func reportWorkspaceState(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, origin.contains(url),
              let state = message.body as? [String: Any] else { return }
        if state["toggleRail"] as? Bool == true {
            if surface == .list { onToggleCompactRail?() }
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
            signedIn = nextSignedIn
            if signedIn { onWorkspaceEntered?() }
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
        onWorkspaceState?(next, name, tabBarHeight)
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
        guard navigationAction.targetFrame?.isMainFrame == true else {
            decisionHandler(.allow)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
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
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if origin.contains(url) {
                webView.load(navigationAction.request)
            } else {
                openOutsideWorkspace(url, userFollowedLink: navigationAction.navigationType == .linkActivated)
            }
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        updateWorkspaceState(.unavailable, name: nil, tabBarHeight: nil)
        let alert = UIAlertController(
            title: "Couldn’t open workspace", message: "Check your connection and try again.", preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Dismiss", style: .cancel))
        alert.addAction(UIAlertAction(title: "Retry", style: .default) { [weak self] _ in
            guard let self else { return }
            self.webView.load(URLRequest(url: self.webView.url ?? self.destination))
        })
        if presentedViewController == nil { present(alert, animated: true) }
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

private final class WorkspaceStateObserver: NSObject, WKScriptMessageHandler {
    private weak var controller: WorkspaceViewController?

    init(controller: WorkspaceViewController) {
        self.controller = controller
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        controller?.reportWorkspaceState(message)
    }
}
