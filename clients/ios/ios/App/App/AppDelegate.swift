import UIKit
import Capacitor
@preconcurrency import UserNotifications

@MainActor
final class PushLaunchRouting {
    static let shared = PushLaunchRouting()
    private(set) weak var router: NotificationRouter?
    private var pendingResponse: UNNotificationResponse?
    private var lastResponse: (request: String, action: String)?

    func attach(_ router: NotificationRouter) {
        self.router = router
        if let pendingResponse {
            self.pendingResponse = nil
            forward(pendingResponse, through: router)
        }
    }

    func receive(_ response: UNNotificationResponse) {
        if WorkspacePushRelay.shared.receiveVerification(response.notification) { return }
        let request = response.notification.request.identifier
        let action = response.actionIdentifier
        if lastResponse?.request == request, lastResponse?.action == action { return }
        lastResponse = (request, action)

        if let router {
            forward(response, through: router)
        } else {
            pendingResponse = response
        }
    }

    private func forward(_ response: UNNotificationResponse, through router: NotificationRouter) {
        router.userNotificationCenter(UNUserNotificationCenter.current(), didReceive: response, withCompletionHandler: {})
    }
}

class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // A notification can start the app before the Capacitor view creates its router.
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
        WorkspacePushDevice.shared.registered(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
        WorkspacePushDevice.shared.registrationFailed()
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        if let response = options.notificationResponse {
            PushLaunchRouting.shared.receive(response)
        }
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        DispatchQueue.main.async {
            PushLaunchRouting.shared.receive(response)
            completionHandler()
            NotificationCenter.default.post(name: WorkspacePushDevice.deliveredNotificationsChanged, object: nil)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        DispatchQueue.main.async {
            if WorkspacePushRelay.shared.receiveVerification(notification) {
                completionHandler([])
                return
            }
            guard let router = PushLaunchRouting.shared.router else {
                completionHandler([])
                return
            }
            router.userNotificationCenter(center, willPresent: notification) { options in
                completionHandler(options)
                DispatchQueue.main.async {
                    NotificationCenter.default.post(name: WorkspacePushDevice.deliveredNotificationsChanged, object: nil)
                }
            }
        }
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        ApplicationDelegateProxy.shared.application(application, supportedInterfaceOrientationsFor: window)
    }
}
