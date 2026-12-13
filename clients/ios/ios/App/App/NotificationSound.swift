import Foundation
import Security

enum NotificationSound {
    case ember, system

    // A device-only opt-out marker shared with the extension, separate from preview keys.
    private static var marker: [String: Any]? {
        guard let group = NotificationPreviewKey.accessGroup else { return nil }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "cloud.eldstad.notification-sound.v1",
            kSecAttrAccount as String: "system",
            kSecAttrAccessGroup as String: group,
            kSecAttrSynchronizable as String: false,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    static func preference(for status: OSStatus) -> Self? {
        switch status {
        case errSecItemNotFound: return .ember
        case errSecSuccess: return .system
        default: return nil
        }
    }

    static var current: Self? {
        guard let marker else { return nil }
        return preference(for: SecItemCopyMatching(marker as CFDictionary, nil))
    }

    func save() -> Bool {
        guard var attributes = Self.marker else { return false }
        switch self {
        case .ember:
            let status = SecItemDelete(attributes as CFDictionary)
            return status == errSecSuccess || status == errSecItemNotFound
        case .system:
            attributes[kSecValueData as String] = Data([1])
            attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let status = SecItemAdd(attributes as CFDictionary, nil)
            return status == errSecSuccess || status == errSecDuplicateItem
        }
    }

    static func emberName(for info: [AnyHashable: Any], preference: Self?) -> String? {
        guard preference == .ember, info["eldstadVerification"] == nil,
              let aps = info["aps"] as? [String: Any], aps["alert"] is [String: Any],
              aps["sound"] as? String == "default" else { return nil }
        if info["workspaceId"] != nil || info["reference"] != nil {
            guard (info["workspaceId"] as? String).flatMap(UUID.init(uuidString:)) != nil,
                  (info["reference"] as? String).flatMap(UUID.init(uuidString:)) != nil else { return nil }
        } else {
            guard let origin = (info["origin"] as? String).flatMap(WorkspaceOrigin.init),
                  let path = info["path"] as? String, origin.messageURL(path) != nil,
                  (info["readReference"] as? String).flatMap(UUID.init(uuidString:)) != nil else { return nil }
        }
        return "Ember.wav"
    }
}
