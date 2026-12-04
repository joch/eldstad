import SwiftUI
import Capacitor

extension ProcessInfo {
    var isEldstadRunningOnMac: Bool { isiOSAppOnMac || isMacCatalystApp }
}

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            CapacitorView()
                .ignoresSafeArea()
                .onChange(of: scenePhase, initial: true) {
                    if scenePhase == .active { Task { await WorkspacePushRelay.shared.drainRevocations() } }
                }
                .onOpenURL { url in
                    SceneDelegateProxy.shared.handle(openURL: url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    SceneDelegateProxy.shared.handle(userActivity: activity)
                }
        }
    }
}
