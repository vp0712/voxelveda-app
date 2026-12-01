import Capacitor
import UserNotifications

/// Add foreground system presentation for inventory alerts while preserving
/// Capacitor's existing JS receipt observers, tap handling and other channels.
final class VoxelInventoryNotificationHandler: NSObject, NotificationHandlerProtocol {
    private let original: NotificationHandlerProtocol

    init(original: NotificationHandlerProtocol) {
        self.original = original
        super.init()
    }

    func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        // The original handler emits pushNotificationReceived exactly once.
        let presentation = original.willPresent(notification: notification)
        guard notification.request.content.userInfo["kind"] as? String == "inventory" else {
            return presentation
        }
        // This requests presentation; iOS notification settings and Focus
        // still decide whether a banner or sound is actually shown.
        return presentation.union([.banner, .list, .sound])
    }

    func didReceive(response: UNNotificationResponse) {
        original.didReceive(response: response)
    }
}
