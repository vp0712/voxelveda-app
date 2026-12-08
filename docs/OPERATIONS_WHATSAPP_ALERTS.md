# WhatsApp operations alerts

The Hub sends new quotation stock shortages and manual stock checks to the Quotation stock WhatsApp group. Customer and supplier payment reminders go to the Payment reminders WhatsApp group. Each message has a generic heading and a link to the Hub, where staff can sign in to see the records.

## Connect the groups

1. In WhatsApp Manager, verify that the production Cloud API phone number has Official Business Account status. Confirm that the Meta app has `whatsapp_business_messaging` permission and is subscribed to that number's WhatsApp Business Account and the Groups webhook fields.
2. Use Meta's Groups API to create a group for each alert category. Set `join_approval_mode` to `approval_required`. Invite each designated staff member and approve their join request once you have matched their WhatsApp identity to their Hub account. Record each group ID and its verified member identities.
3. Submit the four static message templates below for Groups approval. Include `https://app.voxelveda.com` in the template copy and leave record and contact details in the Hub. Approved templates allow alerts to arrive outside the 24-hour service window.

   | Alert type (configuration key) | Suggested template body before the Hub link |
   | --- | --- |
   | `automation_quotation_stock_shortage` | Voxel Veda stock alert. A new quotation has insufficient finished stock. Review the quotation in Operations Hub. |
   | `automation_quotation_stock_review` | Voxel Veda stock alert. A new quotation needs a manual stock check. Review the quotation in Operations Hub. |
   | `automation_customer_payment_due` | Voxel Veda payment reminder. Customer invoices with an open balance are due. Review customer payments in Operations Hub. |
   | `automation_supplier_payment_due` | Voxel Veda payment reminder. Supplier bills with an open balance are due. Review supplier payments in Operations Hub. |

4. Configure these variables on the production Operations Hub service in Railway. Enter the access token in Railway as a secret.

   | Variable | Value |
   | --- | --- |
   | `VV_OPERATIONS_AUTOMATION_ENABLED` | `true` |
   | `VV_OPERATIONS_WHATSAPP_ENABLED` | `true` after verification |
   | `VV_OPERATIONS_WHATSAPP_GRAPH_VERSION` | A supported Graph API version in `vNN.0` format |
   | `VV_OPERATIONS_WHATSAPP_PHONE_NUMBER_ID` | The production sender's phone number ID |
   | `VV_OPERATIONS_WHATSAPP_ACCESS_TOKEN` | The system user access token for the production sender |
   | `VV_OPERATIONS_WHATSAPP_GROUPS` | JSON object keyed by `quotation_stock` and `payment_reminders`. Each entry has the Meta group `id`, a `members` object mapping numeric Hub user IDs to Meta `wa_id` digits or business-scoped `user_id` strings, `templates` mapping that group's two alert types to approved Meta template names, and the Meta `language` code for both templates. Configure either group independently. |

5. Check the Hub's **Automation alert groups** settings against the WhatsApp participants. Every current Hub group member must have a verified mapping. The full participant list must match before sending. To update membership, update the Hub group, the Meta group, and the Railway mapping. To revoke access, remove the user from the Hub group and from the Meta group immediately.
6. Verify a new, authorized stock or payment alert appears in its corresponding WhatsApp group. Meta API acceptance and WhatsApp receipt are separate checks. Set `VV_OPERATIONS_WHATSAPP_ENABLED=false` to pause outbound alerts.

Groups are invite-only and Meta limits each group to eight participants. Quotation alerts queue for new events only. Payment reminders run on the Hub's business date and are rechecked before they send. If Meta acceptance is uncertain after a send attempt, the worker records an unknown outcome so a restart cannot send a duplicate. Check the corresponding WhatsApp group before any manual follow-up.

[Meta Groups API](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/get-started) · [Official Business Accounts](https://developers.facebook.com/documentation/business-messaging/whatsapp/official-business-accounts)
