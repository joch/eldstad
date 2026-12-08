import UIKit
import UserNotifications
import WebKit

enum WorkspacePushError: LocalizedError {
    case unavailable, signedOut, permission, registration, connection, busy, previewStorage, verificationRequired

    var errorDescription: String? {
        switch self {
        case .unavailable: return "Push notifications aren’t available for this workspace."
        case .signedOut: return "Sign in to this workspace again to change notifications."
        case .permission: return "Allow notifications for Eldstad in system settings, then try again."
        case .registration: return "Apple could not register this device for notifications. Try again."
        case .connection: return "Could not update notifications. Check your connection and try again."
        case .busy: return "Notifications are updating. Try again in a moment."
        case .previewStorage: return "Couldn’t update message previews on this device."
        case .verificationRequired: return "Keep Eldstad open and turn on Alerts again to verify this device."
        }
    }
}

@MainActor
final class WorkspacePushDevice {
    static let shared = WorkspacePushDevice()
    static let tokenChanged = Notification.Name("Eldstad.workspacePushTokenChanged")
    static let deliveredNotificationsChanged = Notification.Name("Eldstad.deliveredWorkspaceNotificationsChanged")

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

    func hasDeliveredNotifications(workspaceID: UUID, origin: WorkspaceOrigin) async -> Bool {
        await UNUserNotificationCenter.current().deliveredNotifications().contains { notification in
            let data = notification.request.content.userInfo
            guard data["eldstadVerification"] == nil else { return false }
            if data["workspaceId"] != nil || data["reference"] != nil {
                guard let id = (data["workspaceId"] as? String).flatMap(UUID.init(uuidString:)),
                      let reference = data["reference"] as? String else { return false }
                return id == workspaceID && WorkspaceOrigin.relayReference("/native-notifications/" + reference) != nil
            }
            guard data["origin"] as? String == origin.url.absoluteString, let path = data["path"] as? String else { return false }
            return origin.messageURL(path) != nil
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
        let usesRelay: Bool
        let requiresVerification: Bool
    }

    private struct Settings {
        let account: String
        let available: Bool
        let previews: Bool
        let usesRelay: Bool
    }

    private static let preferencePrefix = "eldstad.nativePushAccount."
    private static let relayPreferencePrefix = "eldstad.nativePushRelay."
    private let workspaceID: UUID
    private let origin: WorkspaceOrigin
    private let webView: WKWebView
    private var updating = false
    private var refreshPending = false
    private var registeredToken: String?
    private var registeredAt: Date?
    private var sessionVersion = 0
    private var needsVerification = false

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
        UserDefaults.standard.removeObject(forKey: relayPreferencePrefix + workspaceID.uuidString)
    }

    static func usesRelay(for workspaceID: UUID) -> Bool {
        UserDefaults.standard.bool(forKey: relayPreferencePrefix + workspaceID.uuidString)
    }

    private var preferredAccount: String? {
        UserDefaults.standard.string(forKey: Self.preferenceKey(workspaceID))
    }

    func sessionChanged() {
        sessionVersion += 1
        registeredToken = nil
        needsVerification = false
    }

    static func relayPreviewKeyID(_ workspaceID: UUID) -> String {
        "relay:" + workspaceID.uuidString.lowercased()
    }

    static func removePreviewKeys(for workspaceID: UUID, origin: WorkspaceOrigin) throws {
        for key in [origin.url.absoluteString, relayPreviewKeyID(workspaceID)] where NotificationPreviewKey.publicKey(for: key) != nil {
            try NotificationPreviewKey.remove(for: key)
        }
    }

    private func previewKeyID(usesRelay: Bool) -> String {
        usesRelay ? Self.relayPreviewKeyID(workspaceID) : origin.url.absoluteString
    }

    func alerts() async throws -> Alerts {
        let settings = try await readSettings()
        let savedRelay = Self.usesRelay(for: workspaceID)
        let usesRelay = settings.available ? settings.usesRelay : savedRelay
        let enabled = preferredAccount == settings.account && usesRelay == savedRelay
        guard enabled || settings.available else { throw WorkspacePushError.unavailable }
        return Alerts(enabled: enabled, previewsAvailable: settings.available && settings.previews,
                      previewsEnabled: enabled && NotificationPreviewKey.publicKey(for: previewKeyID(usesRelay: usesRelay)) != nil,
                      usesRelay: usesRelay, requiresVerification: enabled && usesRelay && needsVerification)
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
            if preferredAccount != settings.account || Self.usesRelay(for: workspaceID) != settings.usesRelay {
                try Self.removePreviewKeys(for: workspaceID, origin: origin)
            }
            let previewKey = NotificationPreviewKey.publicKey(for: previewKeyID(usesRelay: settings.usesRelay))
            try await bind(settings, token: token, previewKey: previewKey, version: version, userInitiated: true)
            guard version == sessionVersion else { throw WorkspacePushError.signedOut }
            if !settings.usesRelay { try WorkspacePushRelay.shared.revoke(workspaceID) }
            UserDefaults.standard.set(settings.account, forKey: Self.preferenceKey(workspaceID))
            UserDefaults.standard.set(settings.usesRelay, forKey: Self.relayPreferencePrefix + workspaceID.uuidString)
            registeredToken = token
            registeredAt = Date()
            needsVerification = false
        } else {
            try Self.removePreviewKeys(for: workspaceID, origin: origin)
            registeredToken = nil
            if Self.usesRelay(for: workspaceID) {
                // The device revocation can finish even if the workspace is offline.
                try WorkspacePushRelay.shared.revoke(workspaceID)
                try? await Self.unsubscribe(in: webView, origin: origin)
            } else {
                try await Self.unsubscribe(in: webView, origin: origin)
            }
            Self.forget(workspaceID)
            needsVerification = false
        }
    }

    func setPreviewsEnabled(_ enabled: Bool) async throws {
        guard !updating else { throw WorkspacePushError.busy }
        updating = true
        defer { finishUpdate() }
        registeredToken = nil
        let usesRelay = Self.usesRelay(for: workspaceID)
        let keyID = previewKeyID(usesRelay: usesRelay)
        if !enabled {
            // Removing the local key also hides any previews already queued by the server.
            do { try NotificationPreviewKey.remove(for: keyID) }
            catch { throw WorkspacePushError.previewStorage }
            refreshPending = true
            return
        }

        let version = sessionVersion
        let settings = try await readSettings()
        guard preferredAccount == settings.account, settings.usesRelay == usesRelay else { throw WorkspacePushError.signedOut }
        guard settings.available && settings.previews else { throw WorkspacePushError.unavailable }
        let token = try await WorkspacePushDevice.shared.registrationToken(requestPermission: false)
        guard version == sessionVersion else { throw WorkspacePushError.signedOut }
        let key: String
        do { key = try NotificationPreviewKey.create(for: keyID) }
        catch { throw WorkspacePushError.previewStorage }
        do {
            try await bind(settings, token: token, previewKey: key, version: version)
            guard version == sessionVersion else { throw WorkspacePushError.signedOut }
            registeredToken = token
            registeredAt = Date()
        } catch {
            try? NotificationPreviewKey.remove(for: keyID)
            throw error
        }
    }

    func clearPreviewsAfterSignOut() async {
        let usesRelay = Self.usesRelay(for: workspaceID)
        guard usesRelay || NotificationPreviewKey.publicKey(for: previewKeyID(usesRelay: false)) != nil else { return }
        let version = sessionVersion
        do {
            _ = try await readSettings()
        } catch WorkspacePushError.signedOut where version == sessionVersion {
            try? Self.removePreviewKeys(for: workspaceID, origin: origin)
            if usesRelay { try? WorkspacePushRelay.shared.revoke(workspaceID) }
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
            let usesRelay = Self.usesRelay(for: workspaceID)
            let renewalDue = usesRelay && Date().timeIntervalSince(registeredAt ?? .distantPast) >= 86400
            guard version == sessionVersion, registeredToken != token || renewalDue else { return }
            let settings = try await readSettings()
            guard version == sessionVersion else { return }
            guard settings.account == account else {
                try Self.removePreviewKeys(for: workspaceID, origin: origin)
                if usesRelay { try WorkspacePushRelay.shared.revoke(workspaceID) }
                Self.forget(workspaceID)
                return
            }
            // Moving from direct delivery to the relay requires the user's opt-in.
            guard settings.available, settings.usesRelay == usesRelay else { return }
            let key = NotificationPreviewKey.publicKey(for: previewKeyID(usesRelay: usesRelay))
            try await bind(settings, token: token, previewKey: key, version: version)
            if version == sessionVersion {
                registeredToken = token
                registeredAt = Date()
            }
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
        let answer = try await Self.request("GET", path: "/api/push/native?relay=1", in: webView, origin: origin)
        guard let account = answer["accountId"] as? String, !account.isEmpty else { throw WorkspacePushError.signedOut }
        return Settings(account: account, available: answer["available"] as? Bool == true,
                        previews: answer["previews"] as? Bool == true, usesRelay: answer["transport"] as? String == "relay")
    }

    private func bind(_ settings: Settings, token: String, previewKey: String?, version: Int, userInitiated: Bool = false) async throws {
        var binding = ["installationId": WorkspacePushDevice.shared.installationID, "accountId": settings.account]
        if !settings.usesRelay {
            binding["token"] = token
            binding["previewKey"] = previewKey
            _ = try await Self.request("PUT", path: "/api/push/native/subscription", in: webView, origin: origin, binding: binding)
            return
        }

        let answer = try await Self.request("POST", path: "/api/push/native/relay/pair", in: webView, origin: origin, binding: binding)
        guard version == sessionVersion else { throw WorkspacePushError.signedOut }
        guard let ticket = answer["ticket"] as? String,
              ticket.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else { throw WorkspacePushError.connection }
        let relay = WorkspacePushRelay.shared
        let registration: WorkspacePushRelay.Registration
        do {
            registration = try await relay.redeem(ticket: ticket, token: token, workspaceID: workspaceID, userInitiated: userInitiated)
        } catch WorkspacePushError.verificationRequired {
            if version == sessionVersion { needsVerification = true }
            throw WorkspacePushError.verificationRequired
        }
        do {
            guard version == sessionVersion else { throw WorkspacePushError.signedOut }
            binding["ticket"] = ticket
            binding["registrationId"] = registration.registrationId.uuidString.lowercased()
            binding["workspaceId"] = workspaceID.uuidString.lowercased()
            binding["previewKey"] = previewKey
            let activationPath = "/api/push/native/relay/activate"
            do {
                _ = try await Self.request("POST", path: activationPath, in: webView, origin: origin, binding: binding)
            } catch WorkspacePushError.connection {
                // The workspace may have committed even if the native client missed its response.
                guard version == sessionVersion else { throw WorkspacePushError.signedOut }
                _ = try await Self.request("POST", path: activationPath, in: webView, origin: origin, binding: binding)
            }
            guard version == sessionVersion else { throw WorkspacePushError.signedOut }
            try relay.finish(registration, for: workspaceID, activated: true)
            needsVerification = false
        } catch {
            try? relay.finish(registration, for: workspaceID, activated: false)
            throw error
        }
    }

    static func unsubscribe(in webView: WKWebView, origin: WorkspaceOrigin) async throws {
        do {
            _ = try await request("DELETE", path: "/api/push/native/subscription", in: webView, origin: origin,
                                  binding: ["installationId": WorkspacePushDevice.shared.installationID])
        } catch WorkspacePushError.signedOut {
            // The server binding belongs to the expired or signed-out session.
        }
    }

    static func relayDestination(_ reference: UUID, in webView: WKWebView, origin: WorkspaceOrigin) async throws -> URL {
        let path = "/api/push/native/relay/destination/" + reference.uuidString.lowercased()
        let answer = try await request("GET", path: path, in: webView, origin: origin)
        guard let destination = (answer["path"] as? String).flatMap(origin.messageURL) else { throw WorkspacePushError.connection }
        return destination
    }

    private static func request(
        _ method: String,
        path: String,
        in webView: WKWebView,
        origin: WorkspaceOrigin,
        binding: [String: String] = [:]
    ) async throws -> [String: Any] {
        guard let current = webView.url, origin.contains(current) else { throw WorkspacePushError.connection }
        let result: Any?
        do {
            result = try await webView.callAsyncJavaScript(
                """
                if (window.location.origin !== new URL(origin).origin) throw new Error('Workspace origin changed.');
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 8000);
                const options = { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal };
                try {
                    const response = await fetch(new URL(path, origin), method === 'GET' ? options : {
                        ...options, method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(binding)
                    });
                    const data = response.ok && response.status !== 204 ? await response.json() : {};
                    return { ...data, status: response.status };
                } finally {
                    clearTimeout(timer);
                }
                """,
                arguments: ["origin": origin.url.absoluteString, "path": path, "method": method, "binding": binding],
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
        case 200...299: return answer
        case 401: throw WorkspacePushError.signedOut
        case 409 where method == "PUT" || method == "POST": throw WorkspacePushError.signedOut
        case 404, 405, 503: throw WorkspacePushError.unavailable
        default: throw WorkspacePushError.connection
        }
    }
}
