import Foundation
import Security

let id = UUID().uuidString.lowercased()
let aps = ["sound": "default", "alert": ["title": "Eldstad", "body": "New message"]] as [String: Any]
let direct: [String: Any] = ["aps": aps, "origin": "https://example.org", "path": "/messages/\(id)", "readReference": id]
let relay: [String: Any] = ["aps": aps, "workspaceId": id, "reference": id]

precondition(NotificationSound.preference(for: errSecItemNotFound) == .ember)
precondition(NotificationSound.preference(for: errSecSuccess) == .system)
precondition(NotificationSound.preference(for: errSecInteractionNotAllowed) == nil)
for var info in [direct, relay] {
    precondition(NotificationSound.emberName(for: info, preference: .ember) == "Ember.wav")
    precondition(NotificationSound.emberName(for: info, preference: .system) == nil)
    precondition(NotificationSound.emberName(for: info, preference: nil) == nil)
    info["preview"] = ["box": "invalid"]
    precondition(NotificationPreviewKey.decrypt(info) == nil)
    precondition(NotificationSound.emberName(for: info, preference: .ember) != nil)
    info["eldstadVerification"] = ["proof": "test"]
    precondition(NotificationSound.emberName(for: info, preference: .ember) == nil)
    info.removeValue(forKey: "eldstadVerification")
    info["aps"] = ["alert": ["body": "Silent"]]
    precondition(NotificationSound.emberName(for: info, preference: .ember) == nil)
}
precondition(NotificationSound.emberName(for: ["aps": aps], preference: .ember) == nil)
