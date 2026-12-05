import Foundation
import Security
import UIKit
@preconcurrency import UserNotifications

@MainActor
final class WorkspacePushRelay {
    static let shared = WorkspacePushRelay()

    struct Registration: Codable {
        let registrationId: UUID
        let revokeToken: String
        let receivedAt: Date
        let verified: Bool?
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
    private var waitingForVerification = false
    private var receivedChallenges: [UUID: String] = [:]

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

    func redeem(ticket: String, token: String, workspaceID: UUID, userInitiated: Bool) async throws -> Registration {
        guard !removedWorkspaces.contains(workspaceID) else { throw WorkspacePushError.signedOut }
        let fields = [
            "ticket": ticket, "token": token, "workspaceId": workspaceID.uuidString.lowercased(),
        ]
        if let prior = try read().active[workspaceID], prior.verified == true {
            var renewal = fields
            renewal["previousRegistrationId"] = prior.registrationId.uuidString.lowercased()
            let (status, data) = try await post("/v1/pairings/renew-verified", fields: renewal, bearer: prior.revokeToken)
            if status != 409 {
                return try saveReceipt(status: status, data: data, workspaceID: workspaceID, verified: true)
            }
            // Dash preserves the unconsumed ticket when the previous registration is ineligible.
            guard userInitiated else { throw WorkspacePushError.verificationRequired }
        }
        if !userInitiated {
            let (status, data) = try await post("/v1/pairings/redeem", fields: fields)
            if status == 409 { throw WorkspacePushError.verificationRequired }
            return try saveReceipt(status: status, data: data, workspaceID: workspaceID, verified: false)
        }

        guard !waitingForVerification else { throw WorkspacePushError.busy }
        waitingForVerification = true
        defer {
            waitingForVerification = false
            receivedChallenges.removeAll()
        }
        let (status, data) = try await post("/v1/pairings/redeem-verified", fields: fields)
        let registration = try saveReceipt(status: status, data: data, workspaceID: workspaceID, verified: true)
        do {
            try await verify(registration, workspaceID: workspaceID)
            return registration
        } catch {
            try? finish(registration, for: workspaceID, activated: false)
            throw error
        }
    }

    // The APNs alert can arrive before the redeem response. Keep only a small in-memory buffer
    // during the one explicit verification in progress.
    func receiveVerification(_ notification: UNNotification) -> Bool {
        guard let challenge = VerificationChallenge(notification) else { return false }
        if waitingForVerification, receivedChallenges.count < 8 {
            receivedChallenges[challenge.registrationID] = challenge.proof
        }
        return true
    }

    private struct VerificationChallenge {
        let registrationID: UUID
        let proof: String

        init?(_ notification: UNNotification) {
            guard let fields = notification.request.content.userInfo["eldstadVerification"] as? [String: String],
                  let registrationID = fields["registrationId"].flatMap(UUID.init(uuidString:)),
                  let proof = fields["proof"],
                  proof.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else { return nil }
            self.registrationID = registrationID
            self.proof = proof
        }
    }

    private func verify(_ registration: Registration, workspaceID: UUID) async throws {
        let center = UNUserNotificationCenter.current()
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(25)
        while clock.now < deadline {
            try Task.checkCancellation()
            guard !removedWorkspaces.contains(workspaceID) else { throw WorkspacePushError.signedOut }
            guard UIApplication.shared.applicationState != .background else { throw WorkspacePushError.verificationRequired }
            let delivered = await center.deliveredNotifications().first {
                VerificationChallenge($0)?.registrationID == registration.registrationId
            }
            if let proof = receivedChallenges[registration.registrationId] ?? delivered.flatMap(VerificationChallenge.init)?.proof {
                try await acknowledge(proof, registration: registration, workspaceID: workspaceID)
                if let delivered {
                    center.removeDeliveredNotifications(withIdentifiers: [delivered.request.identifier])
                }
                return
            }
            try await Task.sleep(for: .milliseconds(700))
        }
        throw WorkspacePushError.verificationRequired
    }

    private func acknowledge(_ proof: String, registration: Registration, workspaceID: UUID) async throws {
        let path = "/v1/registrations/\(registration.registrationId.uuidString.lowercased())/verify"
        for attempt in 0..<2 {
            try Task.checkCancellation()
            guard !removedWorkspaces.contains(workspaceID) else { throw WorkspacePushError.signedOut }
            guard UIApplication.shared.applicationState != .background else { throw WorkspacePushError.verificationRequired }
            do {
                let (status, _) = try await post(path, fields: ["proof": proof], bearer: registration.revokeToken)
                guard status == 204 else { throw WorkspacePushError.verificationRequired }
                return
            } catch let error as URLError where attempt == 0 &&
                [.timedOut, .networkConnectionLost].contains(error.code) {
                // Dash can safely acknowledge the same proof again if its first response was lost.
                continue
            }
        }
    }

    private func post(_ path: String, fields: [String: String], bearer: String? = nil) async throws -> (Int, Data) {
        var request = URLRequest(url: endpoint.appending(path: path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONEncoder().encode(fields)
        let (data, response) = try await session.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw WorkspacePushError.connection }
        return (status, data)
    }

    private func saveReceipt(status: Int, data: Data, workspaceID: UUID, verified: Bool) throws -> Registration {
        guard status == 200, let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
              receipt.revokeToken.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil
        else { throw WorkspacePushError.connection }
        let registration = Registration(registrationId: receipt.registrationId, revokeToken: receipt.revokeToken,
                                        receivedAt: Date(), verified: verified)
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
