import UIKit
import UserNotifications
import WebKit

enum WorkspacePushError: LocalizedError {
    case unavailable, signedOut, permission, registration, connection, busy, previewStorage

    var errorDescription: String? {
        switch self {
        case .unavailable: return "This workspace does not offer native notifications yet."
        case .signedOut: return "Sign in to this workspace again to change notifications."
        case .permission: return "Allow notifications for Eldstad in system settings, then try again."
        case .registration: return "Apple could not register this device for notifications. Try again."
        case .connection: return "Could not update notifications. Check your connection and try again."
        case .busy: return "Notifications are updating. Try again in a moment."
        case .previewStorage: return "Couldn’t update message previews on this device."
        }
    }
}

@MainActor
final class WorkspacePushDevice {
    static let shared = WorkspacePushDevice()
    static let tokenChanged = Notification.Name("Eldstad.workspacePushTokenChanged")

    let installationID: String
    private var token: String?
    private var requests: [CheckedContinuation<String, Error>] = []
    private var timeout: Task<Void, Never>?

    private init() {
        let defaults = UserDefaults.standard
        let key = "eldstad.nativePushInstallation"
        let id = defaults.string(forKey: key).flatMap(UUID.init(uuidString:)) ?? UUID()
        installationID = id.uuidString.lowercased()
        defaults.set(installationID, forKey: key)
    }

    func registrationToken(requestPermission: Bool) async throws -> String {
        let center = UNUserNotificationCenter.current()
        let status = await center.notificationSettings().authorizationStatus
        if status == .notDetermined, requestPermission {
            guard try await center.requestAuthorization(options: [.alert, .sound, .badge]) else {
                throw WorkspacePushError.permission
            }
        } else if !Self.isAuthorized(status) {
            throw WorkspacePushError.permission
        }
        if let token { return token }

        return try await withCheckedThrowingContinuation { continuation in
            requests.append(continuation)
            guard timeout == nil else { return }
            timeout = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                self?.registrationFailed()
            }
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func notificationsAllowed() async -> Bool {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        return Self.isAuthorized(status)
    }

    private static func isAuthorized(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }

    func registered(_ data: Data) {
        guard !data.isEmpty else { registrationFailed(); return }
        let next = data.map { String(format: "%02x", $0) }.joined()
        let changed = next != token
        token = next
        completeRequests(with: .success(next))
        if changed { NotificationCenter.default.post(name: Self.tokenChanged, object: nil) }
    }

    func registrationFailed() {
        completeRequests(with: .failure(WorkspacePushError.registration))
    }

    private func completeRequests(with result: Result<String, Error>) {
        timeout?.cancel()
        timeout = nil
        let pending = requests
        requests.removeAll()
        for request in pending { request.resume(with: result) }
    }
}

@MainActor
final class WorkspacePushSubscription {
    struct Alerts {
        let enabled: Bool
        let previewsAvailable: Bool
        let previewsEnabled: Bool
    }

    private struct Settings {
        let account: String
        let available: Bool
        let previews: Bool
    }

    private static let preferencePrefix = "eldstad.nativePushAccount."
    private let workspaceID: UUID
    private let origin: WorkspaceOrigin
    private let webView: WKWebView
    private var updating = false
    private var refreshPending = false
    private var registeredToken: String?
    private var sessionVersion = 0

    init(workspaceID: UUID, origin: WorkspaceOrigin, webView: WKWebView) {
        self.workspaceID = workspaceID
        self.origin = origin
        self.webView = webView
    }

    private static func preferenceKey(_ id: UUID) -> String {
        preferencePrefix + id.uuidString
    }

    static func hasPreference(for workspaceID: UUID) -> Bool {
        UserDefaults.standard.string(forKey: preferenceKey(workspaceID)) != nil
    }

    static func forget(_ workspaceID: UUID) {
        UserDefaults.standard.removeObject(forKey: preferenceKey(workspaceID))
    }

    private var preferredAccount: String? {
        UserDefaults.standard.string(forKey: Self.preferenceKey(workspaceID))
    }

    func sessionChanged() {
        sessionVersion += 1
        registeredToken = nil
    }

    private var previewOrigin: String { origin.url.absoluteString }

    func alerts() async throws -> Alerts {
        let settings = try await readSettings()
        let enabled = preferredAccount == settings.account
        guard enabled || settings.available else { throw WorkspacePushError.unavailable }
        return Alerts(enabled: enabled, previewsAvailable: settings.available && settings.previews,
                      previewsEnabled: enabled && NotificationPreviewKey.publicKey(for: previewOrigin) != nil)
    }

    func setEnabled(_ enabled: Bool) async throws {
        guard !updating else { throw WorkspacePushError.busy }
        updating = true
        defer { finishUpdate() }
        let version = sessionVersion
        if enabled {
            let settings = try await readSettings()
            guard settings.available else { throw WorkspacePushError.unavailable }
            let token = try await WorkspacePushDevice.shared.registrationToken(requestPermission: true)
            guard version == sessionVersion else { throw WorkspacePushError.signedOut }
            if preferredAccount != settings.account && NotificationPreviewKey.publicKey(for: previewOrigin) != nil {
                try NotificationPreviewKey.remove(for: previewOrigin)
            }
            _ = try await Self.request("PUT", in: webView, origin: origin, accountID: settings.account, token: token)
            UserDefaults.standard.set(settings.account, forKey: Self.preferenceKey(workspaceID))
            if version == sessionVersion { registeredToken = token }
        } else {
            if NotificationPreviewKey.publicKey(for: previewOrigin) != nil {
                try NotificationPreviewKey.remove(for: previewOrigin)
            }
            registeredToken = nil
            try await Self.unsubscribe(in: webView, origin: origin)
            Self.forget(workspaceID)
        }
    }

    func setPreviewsEnabled(_ enabled: Bool) async throws {
        guard !updating else { throw WorkspacePushError.busy }
        updating = true
        defer { finishUpdate() }
        registeredToken = nil
        if !enabled {
            // Removing the local key also hides any previews already queued by the server.
            do { try NotificationPreviewKey.remove(for: previewOrigin) }
            catch { throw WorkspacePushError.previewStorage }
            refreshPending = true
            return
        }

        let version = sessionVersion
        let settings = try await readSettings()
        guard preferredAccount == settings.account else { throw WorkspacePushError.signedOut }
        guard settings.available && settings.previews else { throw WorkspacePushError.unavailable }
        let token = try await WorkspacePushDevice.shared.registrationToken(requestPermission: false)
        guard version == sessionVersion else { throw WorkspacePushError.signedOut }
        let key: String
        do { key = try NotificationPreviewKey.create(for: previewOrigin) }
        catch { throw WorkspacePushError.previewStorage }
        do {
            _ = try await Self.request("PUT", in: webView, origin: origin, accountID: settings.account, token: token, previewKey: key)
            guard version == sessionVersion else { throw WorkspacePushError.signedOut }
            registeredToken = token
        } catch {
            try? NotificationPreviewKey.remove(for: previewOrigin)
            throw error
        }
    }

    func clearPreviewsAfterSignOut() async {
        guard NotificationPreviewKey.publicKey(for: previewOrigin) != nil else { return }
        let version = sessionVersion
        do {
            _ = try await readSettings()
        } catch WorkspacePushError.signedOut where version == sessionVersion {
            try? NotificationPreviewKey.remove(for: previewOrigin)
        } catch {
            // An unavailable server does not establish that the account signed out.
        }
    }

    func refresh() async {
        guard let account = preferredAccount else { return }
        guard !updating else { refreshPending = true; return }
        updating = true
        defer { finishUpdate() }
        let version = sessionVersion
        do {
            let token = try await WorkspacePushDevice.shared.registrationToken(requestPermission: false)
            guard version == sessionVersion, registeredToken != token else { return }
            let key = NotificationPreviewKey.publicKey(for: previewOrigin)
            _ = try await Self.request("PUT", in: webView, origin: origin, accountID: account, token: token, previewKey: key)
            if version == sessionVersion { registeredToken = token }
        } catch {
            // A prompted action reports errors. A later sign-in, foreground, or token change retries refresh.
        }
    }

    private func finishUpdate() {
        updating = false
        guard refreshPending else { return }
        refreshPending = false
        Task { [weak self] in await self?.refresh() }
    }

    private func readSettings() async throws -> Settings {
        let answer = try await Self.request("GET", in: webView, origin: origin)
        guard let account = answer["accountId"] as? String, !account.isEmpty else { throw WorkspacePushError.signedOut }
        return Settings(account: account, available: answer["available"] as? Bool == true, previews: answer["previews"] as? Bool == true)
    }

    static func unsubscribe(in webView: WKWebView, origin: WorkspaceOrigin) async throws {
        do {
            _ = try await request("DELETE", in: webView, origin: origin)
        } catch WorkspacePushError.signedOut {
            // The server binding belongs to the expired or signed-out session.
        }
    }

    private static func request(
        _ method: String,
        in webView: WKWebView,
        origin: WorkspaceOrigin,
        accountID: String? = nil,
        token: String? = nil,
        previewKey: String? = nil
    ) async throws -> [String: Any] {
        guard let current = webView.url, origin.contains(current) else { throw WorkspacePushError.connection }
        var binding: [String: String] = ["installationId": WorkspacePushDevice.shared.installationID]
        if let accountID { binding["accountId"] = accountID }
        if let token { binding["token"] = token }
        if let previewKey { binding["previewKey"] = previewKey }
        let result: Any?
        do {
            result = try await webView.callAsyncJavaScript(
                """
                if (window.location.origin !== new URL(origin).origin) throw new Error('Workspace origin changed.');
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 8000);
                const options = { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal };
                try {
                    if (method === 'GET') {
                        const config = await fetch(new URL('/api/push/native', origin), options);
                        if (!config.ok) return { status: config.status };
                        const { available, accountId, previews } = await config.json();
                        return { status: 200, accountId, available, previews: previews === true };
                    }
                    const subscription = await fetch(new URL('/api/push/native/subscription', origin), {
                        ...options, method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(binding)
                    });
                    return { status: subscription.status };
                } finally {
                    clearTimeout(timer);
                }
                """,
                arguments: ["origin": origin.url.absoluteString, "method": method, "binding": binding],
                in: nil,
                contentWorld: .defaultClient
            )
        } catch {
            throw WorkspacePushError.connection
        }

        guard let answer = result as? [String: Any], let status = answer["status"] as? Int else {
            throw WorkspacePushError.connection
        }
        switch status {
        case 200 where method == "GET", 204 where method != "GET": return answer
        case 401: throw WorkspacePushError.signedOut
        case 409 where method == "PUT": throw WorkspacePushError.signedOut
        case 404, 405, 503: throw WorkspacePushError.unavailable
        default: throw WorkspacePushError.connection
        }
    }
}
