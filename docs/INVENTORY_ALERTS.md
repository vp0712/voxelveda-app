# Inventory alerts

The existing notification bell includes **Production inventory** for the configured owner. Stock, Raw Material and Packaging create one alert for each new record and for each actual change in received or available quantity. For an existing item, a move from above its previous limit to at or below its current limit generates one low-stock alert for that update. Going back above the limit makes a later crossing eligible. Notification rows use the same transaction as the inventory change and its audit trail.

The push preview shows the action, item name and the account display name of the person who made the change, for example “New stock added · PLA by Admin”. The signed-in register and Notification Centre show quantities, thresholds and batch references.

## Activation

- Verify the owner's active internal account and permanent `VIEW_INVENTORY` permission in the existing account administration. Use that signed-in account's numeric `user.id` from `/api/auth/me` for `VV_ALERT_OWNER_USER_ID`.
- Set `VV_INVENTORY_ALERTS_ENABLED=true` in the environment being verified. The checked-in example starts disabled. With `VV_STOCK_BATCH_ALERT_LEVEL=0`, a batch reaches low stock when it runs out. A positive whole-unit value sets the low-stock limit for each finished Stock batch. Raw Material and Packaging use their saved Reorder Levels.
- For Web Push, use the existing worker and a stable VAPID pair in the service's secret variables, `DEVICE_PUSH_VAPID_PUBLIC_KEY` and `DEVICE_PUSH_VAPID_PRIVATE_KEY`. The public key is provided to the browser when making its subscription.
- On iPhone, open the HTTPS site in Safari and choose **Share → Add to Home Screen**. Open the installed web app and sign in. In **Profile → Device notifications**, enable inventory alerts and allow notifications. A push-enabled native installation can use the same setting with its existing provider.
- In an isolated test environment, create one batch and both material types. Update the quantities, cross the limits, restock above the limits, then cross again. Confirm the recorded actor, filtered list, global unread badge and the preview on a signed-in phone. Verify provider acceptance separately from display on the phone.

## Sources

The internal inventory adapter accepts known source names and persisted records from the existing stock and material transactions. It chooses the canonical destination and recipient on the server. Approved external sources can be added as separate adapters. Each source will need its own rotated server-side HMAC key, a short timestamp window, bounded exact schema and request sizes, a per-source rate limit and durable source-plus-event-ID deduplication. Map the recipient and destination from configuration on the server and verify HMAC over the raw body with a constant-time comparison. The current release handles the three internal inventory sources.
