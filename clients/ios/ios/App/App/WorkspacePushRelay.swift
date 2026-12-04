import Foundation
import Security

@MainActor
final class WorkspacePushRelay {
    static let shared = WorkspacePushRelay()

    struct Registration: Codable {
        let registrationId: UUID
        let revokeToken: String
        let receivedAt: Date
    }

    private struct Receipt: Decodable {
        let registrationId: UUID
        let revokeToken: String
    }

    private struct Store: Codable {
        var active: [UUID: Registration] = [:]
        var revocations: [UUID: Registration] = [:]
    }

    private static let keychainQuery: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "cloud.eldstad.push-relay",
        kSecAttrAccount as String: "registrations",
        kSecUseDataProtectionKeychain as String: true,
        kSecAttrSynchronizable as String: false,
    ]

    private let endpoint: URL
    private let session: URLSession
    private var activating: Set<UUID> = []
    private var removedWorkspaces: Set<UUID> = []
    private var draining = false

    private init() {
        #if DEBUG
        if let configured = ProcessInfo.processInfo.environment["ELDSTAD_RELAY_TEST_URL"],
           let origin = WorkspaceOrigin(configured), origin.url.scheme == "http" {
            endpoint = origin.url
        } else {
            endpoint = URL(string: "https://dash.eldstad.cloud")!
        }
        #else
        endpoint = URL(string: "https://dash.eldstad.cloud")!
        #endif
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForRequest = 8
        configuration.timeoutIntervalForResource = 10
        session = URLSession(configuration: configuration, delegate: NoRelayRedirects(), delegateQueue: nil)
    }

    func redeem(ticket: String, token: String, workspaceID: UUID) async throws -> Registration {
        guard !removedWorkspaces.contains(workspaceID) else { throw WorkspacePushError.signedOut }
        var request = URLRequest(url: endpoint.appending(path: "/v1/pairings/redeem"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode([
            "ticket": ticket, "token": token, "workspaceId": workspaceID.uuidString.lowercased(),
        ])
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
              receipt.revokeToken.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil
        else { throw WorkspacePushError.connection }
        let registration = Registration(registrationId: receipt.registrationId, revokeToken: receipt.revokeToken, receivedAt: Date())
        // Keep the new receipt revocable even if the app stops between redeeming and activation.
        var store = try read()
        store.revocations[registration.registrationId] = registration
        try write(store)
        if removedWorkspaces.contains(workspaceID) {
            Task { await drainRevocations() }
            throw WorkspacePushError.signedOut
        }
        activating.insert(registration.registrationId)
        return registration
    }

    func finish(_ registration: Registration, for workspaceID: UUID, activated: Bool) throws {
        defer {
            activating.remove(registration.registrationId)
            Task { await drainRevocations() }
        }
        guard activated else { return }
        guard !removedWorkspaces.contains(workspaceID) else { throw WorkspacePushError.signedOut }
        var store = try read()
        store.revocations.removeValue(forKey: registration.registrationId)
        if let previous = store.active.updateValue(registration, forKey: workspaceID),
           previous.registrationId != registration.registrationId {
            store.revocations[previous.registrationId] = previous
        }
        try write(store)
    }

    func revoke(_ workspaceID: UUID) throws {
        var store = try read()
        if let registration = store.active.removeValue(forKey: workspaceID) {
            store.revocations[registration.registrationId] = registration
            try write(store)
        }
        Task { await drainRevocations() }
    }

    func removeWorkspace(_ workspaceID: UUID, relayEnabled: Bool) throws {
        do { try revoke(workspaceID) }
        catch where !relayEnabled {
            // Removing a workspace that never enabled the relay does not depend on its Keychain store.
        }
        removedWorkspaces.insert(workspaceID)
    }

    func restoreWorkspace(_ workspaceID: UUID) {
        removedWorkspaces.remove(workspaceID)
    }

    func drainRevocations() async {
        guard !draining, let store = try? read() else { return }
        draining = true
        defer { draining = false }
        for (id, registration) in store.revocations where !activating.contains(id) {
            do {
                // Allow for the pending activation window on top of the relay's 30-day lease.
                if Date().timeIntervalSince(registration.receivedAt) < 31 * 86400 {
                    var request = URLRequest(url: endpoint.appending(path: "/v1/registrations/\(id.uuidString.lowercased())"))
                    request.httpMethod = "DELETE"
                    request.setValue("Bearer \(registration.revokeToken)", forHTTPHeaderField: "Authorization")
                    let (_, response) = try await session.data(for: request)
                    guard let status = (response as? HTTPURLResponse)?.statusCode,
                          [204, 404, 410].contains(status) else { continue }
                }
                var latest = try read()
                latest.revocations.removeValue(forKey: id)
                try write(latest)
            } catch {
                // Retry from the Keychain when the app returns to the foreground.
            }
        }
    }

    private func read() throws -> Store {
        var query = Self.keychainQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return Store() }
        guard status == errSecSuccess, let value = result as? Data else { throw WorkspacePushError.registration }
        return try JSONDecoder().decode(Store.self, from: value)
    }

    private func write(_ value: Store) throws {
        let data = try JSONEncoder().encode(value)
        let updated = SecItemUpdate(Self.keychainQuery as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw WorkspacePushError.registration }
        var item = Self.keychainQuery
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw WorkspacePushError.registration }
    }
}

private final class NoRelayRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
