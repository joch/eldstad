import Foundation
import UIKit
@preconcurrency import UserNotifications
import WebKit

@MainActor
enum WorkspaceNotificationCleanup {
    private static let batchSize = 40

    struct Notice: Hashable {
        enum Destination: Hashable {
            case workspace(UUID)
            case origin(URL)
        }

        let identifier: String
        let reference: UUID
        let destination: Destination

        init?(identifier: String, data: [AnyHashable: Any]) {
            guard data["eldstadVerification"] == nil else { return nil }
            if data["workspaceId"] != nil || data["reference"] != nil {
                guard let workspaceID = (data["workspaceId"] as? String).flatMap(UUID.init(uuidString:)),
                      let relayReference = (data["reference"] as? String).flatMap(UUID.init(uuidString:)) else { return nil }
                destination = .workspace(workspaceID)
                reference = relayReference
            } else {
                // Older direct notices lack a recipient-bound reference.
                guard let origin = (data["origin"] as? String).flatMap(WorkspaceOrigin.init),
                      let path = data["path"] as? String, origin.messageURL(path) != nil,
                      let readReference = (data["readReference"] as? String).flatMap(UUID.init(uuidString:)) else { return nil }
                destination = .origin(origin.url)
                reference = readReference
            }
            self.identifier = identifier
        }

        func matches(_ workspace: WorkspaceEntry) -> Bool {
            switch destination {
            case let .workspace(id): return id == workspace.id
            case let .origin(origin): return origin == workspace.origin.url
            }
        }
    }

    static func deliveredNotices() async -> [Notice] {
        await UNUserNotificationCenter.current().deliveredNotifications().compactMap {
            Notice(identifier: $0.request.identifier, data: $0.request.content.userInfo)
        }
    }

    static func dismissReadNotices(_ notices: [Notice], origin: WorkspaceOrigin, store: WKWebsiteDataStore,
                                   client: WorkspaceAccountReadClient) async {
        let byReference = Dictionary(grouping: notices, by: \.reference)
        let references = Array(byReference.keys)
        for offset in stride(from: 0, to: references.count, by: batchSize) {
            let batch = Array(references.dropFirst(offset).prefix(batchSize))
            guard !Task.isCancelled,
                  let read = await client.readNotificationReferences(batch, origin: origin, store: store),
                  !Task.isCancelled, UIApplication.shared.applicationState == .active else { return }
            let confirmed = batch.filter(read.contains).flatMap { byReference[$0, default: []] }
            guard !confirmed.isEmpty else { continue }
            // A notification may have been replaced while the server check was in flight.
            let current = Set(await deliveredNotices())
            guard !Task.isCancelled, UIApplication.shared.applicationState == .active else { return }
            let identifiers = confirmed.filter(current.contains).map(\.identifier)
            if !identifiers.isEmpty {
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
            }
        }
    }
}
