import SwiftUI
import Capacitor

private final class PushCapacitorViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        if let bridge {
            bridge.registerPluginInstance(WorkspacesPlugin())
            PushLaunchRouting.shared.attach(bridge.notificationRouter)
        }
    }
}

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        PushCapacitorViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}
