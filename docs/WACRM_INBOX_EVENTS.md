# WhatsApp inbox notices

The optional Hub receiver records one generic bell notification for each incoming WhatsApp message. It never sends a WhatsApp message. The source inbox holds message content and contacts. Hub stores a recipient-scoped digest of the CRM account, event type and WhatsApp message ID using its existing notification unique index. Concurrent duplicate inserts and repeat dispatches keep the same notification and read state.

1. Install this patch in the Voxel Hub. Keep the event feature disabled until the HTTPS endpoint and CRM account are ready.
2. With a temporary CRM API key scoped to `webhooks:manage`, register the HTTPS Hub URL once using the CRM's `POST /api/v1/webhooks` JSON below. List existing endpoints before rerunning the registration. The CRM returns an endpoint UUID and a secret once. Put the returned secret directly into the Hub host's private environment. No CRM API key belongs in the Hub. Revoke the temporary management key after setup.
3. Configure these variables on the Hub. Use `data.account.id` from `GET /api/v1/me` with the temporary CRM key and the intended staff member's numeric Hub account ID. Require an active internal account with permanent `EDIT_CUSTOMERS` access and an independently provisioned login to the matching CRM tenant.
4. Have a tester message the connected number. Confirm one event in the CRM and one generic notice in the eligible Hub account. The launcher lets the notice open `/whatsapp-crm` when its feature and cookie isolation checks pass. Without the launcher, use the CRM inbox directly.
5. To disable, deactivate the CRM webhook first and set `VV_WACRM_EVENTS_ENABLED=false` in the Hub. Re-enable or rotate by registering a new endpoint and switching its ID and signing secret together.

```json
{"url":"https://app.voxelveda.com/api/integrations/wacrm/events","events":["message.received"]}
```

| Hub variable | Set to |
|---|---|
| `VV_WACRM_EVENTS_ENABLED` | `true` to accept deliveries |
| `VV_WACRM_ACCOUNT_ID` | CRM account UUID present in the signed envelope |
| `VV_WACRM_WEBHOOK_ID` | Registered endpoint UUID from `data.id` |
| `VV_WACRM_WEBHOOK_SECRET` | Complete one-time `data.secret` beginning with `whsec_` |
| `VV_WACRM_RECIPIENT_ID` | Configured Hub user ID |

The receiver authenticates `X-Wacrm-Signature` over exact bytes and rejects timestamps more than five minutes away. Upstream attempts each delivery once with a five-second timeout, follows no redirects, and disables the subscription after repeated failures. The inbox remains authoritative if the Hub, its database or the network is unavailable. A successful HTTP 204 means the database committed or recognized an existing notification. Respect the ordinary SYSTEM-category notification preferences when checking the bell. Run `node scripts/wacrm-inbox-events-test.js` from the Hub root.

Protocol reference: https://github.com/ArnasDon/wacrm/blob/97f74e0313d2ba6ec81d12f33058e614c6b11377/docs/public-api.md#outbound-webhooks
