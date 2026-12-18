import CryptoKit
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

let workspace = WorkspaceOrigin("https://chat.example.org")!
let state = String(repeating: "a", count: 43)
let code = String(repeating: "b", count: 43)
let start = "https://chat.example.org/api/auth/google/browser?ticket=\(code)"
precondition(workspace.googleBrowserURL(start) != nil)
for invalid in [start + "&next=evil", start + "#", start.replacingOccurrences(of: ".org/", with: ".org:444/"),
                start.replacingOccurrences(of: ".org/", with: ".org.evil/")] {
    precondition(workspace.googleBrowserURL(invalid) == nil)
}
let callback = "cloud.eldstad.app://google/callback?state=\(state)&"
// AuthenticationServices may carry an empty fragment across redirects.
for valid in [callback + "code=" + code, callback + "code=" + code + "#",
              "cloud.eldstad.app://google/callback?code=\(code)&state=\(state)"] {
    precondition(WorkspaceOrigin.googleResult(URL(string: valid), state: state) == ["code": code])
}
precondition(WorkspaceOrigin.googleResult(URL(string: callback + "error=denied"), state: state) == ["error": "denied"])
for invalid in [callback + "code=" + code + "&error=denied", callback + "code=" + code + "&code=" + code,
                callback + "code=" + code + "#extra", callback + "code=" + code + "&extra=1",
                callback.replacingOccurrences(of: "//google", with: "//user@google") + "code=" + code,
                callback.replacingOccurrences(of: "//google", with: "//google:443") + "code=" + code,
                callback.replacingOccurrences(of: "/callback?", with: "/other?") + "code=" + code,
                callback + "code=" + code + "&state=" + state, callback + "code=short",
                callback.replacingOccurrences(of: state, with: code) + "code=" + code,
                callback.replacingOccurrences(of: "//google", with: "//other") + "code=" + code] {
    precondition(WorkspaceOrigin.googleResult(URL(string: invalid), state: state) == ["error": "failed"])
}
let invite = "/join#eld_link_" + state
precondition(workspace.invitationURL(invite)?.absoluteString == "https://chat.example.org" + invite)
precondition(workspace.invitationURL("//evil.org" + invite) == nil)
precondition(workspace.notificationURL(invite) == nil)

// Exercise the server's real preview envelopes without using a device keychain or APNs.
let fixture = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! [String: Any]
let deviceKey = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(base64Encoded: fixture["key"] as! String)!)
let alerts = fixture["alerts"] as! [[String: Any]]
let titles = ["#general", "Direct message", "Thread reply", "Mention"]
precondition(alerts.count == titles.count * 2)
for (index, var info) in alerts.enumerated() {
    let envelope = EncryptedNotificationPreview(info)!
    let content = try envelope.decrypt(using: deviceKey)
    precondition(content.title == titles[index / 2] && content.body == "Synthetic 👋")
    let path: String
    if let reference = info["reference"] as? String {
        path = "/native-notifications/" + reference
        info["reference"] = id
    } else {
        path = info["path"] as! String
        info["path"] = "/messages/" + id
    }
    precondition(workspace.notificationURL(path)?.absoluteString == workspace.url.absoluteString + path)
    precondition((try? EncryptedNotificationPreview(info)!.decrypt(using: deviceKey)) == nil)
}
