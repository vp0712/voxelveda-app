# Verified customer access

Public registration creates a viewer with the existing basic access. Before a customer can use the Invoice or RFQ register, an administrator must link the account to a verified customer record and grant the applicable permissions. The account and customer IDs stay fixed across requests. Legacy invoices and RFQs use their saved contact address within that authorised association.

## Verify and link an existing customer

1. Ask the customer to sign in and open **Security and sessions → Customer email**. They can request a code and enter it from their registered mailbox. The code expires after 20 minutes and can be used once. A new invitation accepted through its single-use email link also verifies that invited mailbox.
2. Check the active record in **Customers**. Its contact email must match the customer's verified login email. Resolve duplicate active customer records that share a mailbox before linking either record.
3. With **Manage users**, **Manage roles** and **View customers** access, open **Staff & access → Access Control → Customer account link** for the correct user. Select the customer record, enter a reason, and complete security verification. Configure the required Invoice or RFQ grants in the existing **Allowed Sections** controls.
4. Have the customer open their own invoice or RFQ. Review **Customer account link** if access is unavailable. Use **Remove link** with a reason to revoke the association without changing business records.

## Upgrade cases

- Existing customer accounts keep their stored grants. A grant has no commercial effect until the customer verifies their mailbox and an administrator links the correct record.
- An account with an old or unmatched email, a missing or archived customer record, duplicate active customer addresses, or an already linked customer record requires administrator review. Resolve the address or customer records first. Then repeat verification and linkage as needed.
- A login-address change invalidates the old verification and account link. An address change or archive on the customer record makes the saved link inactive. Correct the register and remove the old link before associating a different customer ID.
- Existing staff and administrator authorisation continues through the current permission and record controls. The company-wide Customers register remains restricted to internal accounts.

The additive `20261204_customer_identity.sql` migration creates email reservation, mailbox proof and account link tables. It preserves legacy user, customer, Invoice and RFQ records. It does not backfill associations or infer past mailbox verification from account email fields.

The opened customer screen confirms successful code consumption. A provider-accepted email does not establish inbox receipt. The disposable MySQL verification injects a mail sender and does not contact a provider.
