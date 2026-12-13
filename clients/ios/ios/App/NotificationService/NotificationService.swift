import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        if let name = NotificationSound.emberName(for: content.userInfo, preference: .current) {
            content.sound = UNNotificationSound(named: UNNotificationSoundName(rawValue: name))
        }
        if let preview = NotificationPreviewKey.decrypt(content.userInfo) {
            content.title = preview.title
            content.body = preview.body
        }
        contentHandler(content)
    }
}
