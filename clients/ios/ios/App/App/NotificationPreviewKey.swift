import CryptoKit
import Foundation
import Security

enum NotificationPreviewKey {
    private static let service = "cloud.eldstad.notification-preview.v1"
    private static let groupInfoKey = "EldstadNotificationPreviewKeychainGroup"

    static var accessGroup: String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: groupInfoKey) as? String,
              group.hasSuffix(".cloud.eldstad.app.notification-previews"), !group.contains("$") else {
            return nil
        }
        return group
    }

    private enum Failure: Error {
        case invalidOrigin
        case missingAccessGroup
        case keychain(OSStatus)
    }

    static func publicKey(for origin: String) -> String? {
        guard let key = try? read(for: origin) else { return nil }
        return key.publicKey.rawRepresentation.base64URL
    }

    static func create(for origin: String) throws -> String {
        if let key = try read(for: origin) { return key.publicKey.rawRepresentation.base64URL }

        let key = Curve25519.KeyAgreement.PrivateKey()
        var attributes = try query(for: origin)
        attributes[kSecValueData as String] = key.rawRepresentation
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        if status == errSecDuplicateItem, let existing = try read(for: origin) {
            return existing.publicKey.rawRepresentation.base64URL
        }
        guard status == errSecSuccess else { throw Failure.keychain(status) }
        return key.publicKey.rawRepresentation.base64URL
    }

    static func remove(for origin: String) throws {
        let status = SecItemDelete(try query(for: origin) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.keychain(status) }
    }

    static func decrypt(_ userInfo: [AnyHashable: Any]) -> NotificationPreviewContent? {
        guard let preview = EncryptedNotificationPreview(userInfo),
              let privateKey = try? read(for: preview.keyAccount) else { return nil }
        return try? preview.decrypt(using: privateKey)
    }

    private static func read(for origin: String) throws -> Curve25519.KeyAgreement.PrivateKey? {
        var attributes = try query(for: origin)
        attributes[kSecReturnData as String] = true
        attributes[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure.keychain(status) }
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: data)
    }

    private static func query(for origin: String) throws -> [String: Any] {
        guard !origin.isEmpty, origin.utf8.count <= 1024, !origin.contains(where: \.isNewline) else {
            throw Failure.invalidOrigin
        }
        guard let group = accessGroup else { throw Failure.missingAccessGroup }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: origin,
            kSecAttrAccessGroup as String: group,
            kSecAttrSynchronizable as String: false,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }
}

struct NotificationPreviewContent: Decodable {
    let title: String
    let body: String
}

struct EncryptedNotificationPreview {
    let keyAccount: String
    private let additionalData: Data
    private let sharedInfo: Data
    private let ephemeralKey: Data
    private let box: Data

    init?(_ userInfo: [AnyHashable: Any]) {
        guard let preview = userInfo["preview"] as? [String: Any],
              let publicKey = preview["ephemeralKey"] as? String, publicKey.utf8.count == 43,
              let ephemeralKey = Data(base64URL: publicKey), ephemeralKey.count == 32,
              let payload = preview["box"] as? String, payload.utf8.count <= 4096,
              let box = Data(base64URL: payload), box.count >= 28 else { return nil }
        if userInfo["workspaceId"] != nil || userInfo["reference"] != nil {
            guard let workspace = Self.canonicalUUID(userInfo["workspaceId"]),
                  let reference = Self.canonicalUUID(userInfo["reference"]) else { return nil }
            keyAccount = "relay:" + workspace
            sharedInfo = Data("eldstad-notification-preview-v2".utf8)
            additionalData = Data("\(workspace)\n\(reference)".utf8)
        } else {
            guard let origin = userInfo["origin"] as? String, !origin.isEmpty, origin.utf8.count <= 1024,
                  let path = userInfo["path"] as? String, path.hasPrefix("/"), path.utf8.count <= 1024,
                  !origin.contains(where: \.isNewline), !path.contains(where: \.isNewline) else { return nil }
            keyAccount = origin
            sharedInfo = Data("eldstad-notification-preview-v1".utf8)
            additionalData = Data("\(origin)\n\(path)".utf8)
        }
        self.ephemeralKey = ephemeralKey
        self.box = box
    }

    private static func canonicalUUID(_ value: Any?) -> String? {
        guard let string = value as? String, let id = UUID(uuidString: string),
              id.uuidString.lowercased() == string else { return nil }
        return string
    }

    func decrypt(using privateKey: Curve25519.KeyAgreement.PrivateKey) throws -> NotificationPreviewContent {
        let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: ephemeralKey)
        let secret = try privateKey.sharedSecretFromKeyAgreement(with: peer)
        let key = secret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: Data(),
            sharedInfo: sharedInfo,
            outputByteCount: 32
        )
        let plaintext = try AES.GCM.open(
            AES.GCM.SealedBox(combined: box),
            using: key,
            authenticating: additionalData
        )
        return try JSONDecoder().decode(NotificationPreviewContent.self, from: plaintext)
    }
}

private extension Data {
    var base64URL: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    init?(base64URL encoded: String) {
        let padding = (4 - encoded.utf8.count % 4) % 4
        let base64 = encoded.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/") + String(repeating: "=", count: padding)
        guard let decoded = Data(base64Encoded: base64), decoded.base64URL == encoded else { return nil }
        self = decoded
    }
}
