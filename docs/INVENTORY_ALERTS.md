# Inventory alerts

The existing notification bell includes **Production inventory** for the configured owner. Stock, Raw Material and Packaging create one alert for a new record, including when it starts low. An item going from above its previous limit to at or below the current limit generates a low-stock alert. Going back above the limit makes a later crossing eligible. Notification rows use the same transaction as the inventory change and its audit trail. Existing inventory is never scanned to generate alerts.

## Activation

- Verify the owner's active internal account and permanent `VIEW_INVENTORY` permission in the existing account administration. Use that signed-in account's numeric `user.id` from `/api/auth/me` for `VV_ALERT_OWNER_USER_ID`.
- Set `VV_INVENTORY_ALERTS_ENABLED=true` in the environment being verified. The checked-in example starts disabled. `VV_STOCK_BATCH_ALERT_LEVEL=0` alerts on depletion. A positive whole-unit value applies to each finished Stock batch. Raw Material and Packaging use their saved Reorder Levels.
- For Web Push, use the existing worker and a stable VAPID pair in the service's secret variables, `DEVICE_PUSH_VAPID_PUBLIC_KEY` and `DEVICE_PUSH_VAPID_PRIVATE_KEY`. The public key is provided to the browser when making its subscription.
- On iPhone, open the HTTPS site in Safari and choose **Share → Add to Home Screen**. Open the installed web app and sign in. In **Profile → Device notifications**, enable inventory alerts and allow notifications. A push-enabled native installation can use the same setting with its existing provider.
- In an isolated test environment, create one batch and both material types. Cross the limits, restock above the limits, then cross again. Confirm the filtered list, global unread badge, and a signed-in phone with the app closed. Verify provider acceptance separately from display on the phone.

## Sources

The internal inventory adapter accepts known source names and persisted records from the existing stock and material transactions. It chooses the canonical destination and recipient on the server. Approved external sources can be added as separate adapters. Each source will need its own rotated server-side HMAC key, a short timestamp window, bounded exact schema and request sizes, a per-source rate limit and durable source-plus-event-ID deduplication. Map the recipient and destination from configuration on the server and verify HMAC over the raw body with a constant-time comparison. The current release handles the three internal inventory sources.
