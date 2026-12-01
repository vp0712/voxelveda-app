# Operations Hub WhatsApp alerts

Keep production disabled during Meta onboarding. The recipient is the opted-in owner
only. Do not register or migrate the owner's receiving number as the sender. No
credentials, real numbers, inventory information, or company financial data belong
in source control or test fixtures.

1. Use the official [Cloud API setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview/).
   In Meta's development setup, verify the owner's recipient number and test a
   sample message from the Meta test sender. Have the owner confirm receipt.
2. Use the company's authorised WhatsApp Business Account and a separate
   business sender capable of Cloud API. Obtain a least-privilege server token scoped
   to WhatsApp messaging for that account. Use the deployment's secret settings
   for the token and recipient (E.164); never paste credentials in chat.
3. In WhatsApp Manager submit a non-promotional operational alert template for
   classification and approval. Proposed body, with positional text parameters:
   `Inventory alert from {{1}}.\nEvent: {{2}}\nItem: {{3}}\nStock: {{4}}\nReview this item in Operations Hub.`
   Examples: Voxel Veda Operations Hub; Low stock; Black PETG; 2 kg available.
   Configure the approved name and exact locale (check Meta's supported locales),
   your active Graph API version and the sender Phone Number ID. Confirm template
   classification and any live message charges before enabling.
4. Set the documented WHATSAPP_* environment variables and enable on the
   deployed server only once the sender/recipient and charges are agreed.
   Validate with one clearly marked test item and owner confirmation, using
   existing inventory permissions and a controlled live test. Confirm only
   the below-threshold crossing produces the second alert. Disable by setting
   WHATSAPP_INVENTORY_ENABLED=false and restarting every app replica.

## Behaviour

- New finished-stock batch, Raw Material or Packaging item: one alert; a new
  item already low is called out in the same alert.
- Existing item: one alert when a committed write crosses from healthy to at
  or below its limit. Restocking above the limit rearms the next crossing.
  Finished stock uses the configured common threshold **per batch**, default
  zero; Raw Material and Packaging use the form's per-item reorder level.
- No initial stock scan/historical blast. The SQL outbox shares the same
  transaction as the original stock write. Multiple workers use an atomic
  claim. Accepted means accepted by Meta, not delivered to the handset.
  Ambiguous outcomes are never resent automatically; queued rows expire after
  one hour and are not sent to a newly configured recipient. Monitor the
  restricted DB outbox for failures; alert content contains product and quantity
  only. Set a retention policy for old terminal rows consistent with company policy.
- The event format and transport are reusable. There is intentionally no public
  website endpoint and no browser-side access token. Future sites need an
  authenticated server-side integration, separate allow-listed source and
  authorised recipient mapping before events can be accepted.
