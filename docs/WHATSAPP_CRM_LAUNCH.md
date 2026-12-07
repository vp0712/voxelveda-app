# WhatsApp inbox in the Operations Hub

The Hub menu links to the protected page `/whatsapp-crm`. A staff user with the
existing `EDIT_CUSTOMERS` permission can open the separately hosted
`https://wa.voxelveda.com/inbox` and sign in with their own CRM account.
Configure CRM team membership separately. Turning off the Hub launcher hides
the menu entry and disables its Hub route. Direct CRM access is controlled
by the CRM's own login and membership rules.

## Before putting the CRM on this sibling hostname

1. Check the **effective** Hub session configuration for every running instance.
   This repository's `.env.example` sets `COOKIE_DOMAIN=.voxelveda.com`.
   That scope sends the Hub access cookie to sibling hosts even when someone
   types a CRM URL directly. Keep the CRM hostname unserved through cutover.
2. Plan the portal cookie change with the owner. An unset/empty `COOKIE_DOMAIN`
   issues a host-only cookie. `app.voxelveda.com` scopes it to the Hub and its
   descendants, excluding its sibling `wa.voxelveda.com`. Check other portals
   for dependencies on the shared domain before applying this change. The QR
   staff device and pairing cookies on `qr.voxelveda.com` are already host-only.
3. Stop issuing broad-domain sessions on **all** instances. Expire previously
   issued domain-scoped cookies with their original name, domain and path, or
   wait until all of them have expired. Under this Hub revision the broad
   `vv_session` access cookie has a maximum lifetime of 15 minutes from its
   last issuance. Check any older deployments, proxies, and other sibling apps
   for longer-lived or differently named broad-domain credentials. Allow for
   clock skew. Test a signed-in browser that held the previous cookie and
   verify its cookie scopes by name and domain only. Keep CRM and proxy logs
   free of Cookie and Authorization headers.
4. If shared-domain Hub credentials are required, use a separately registered
   CRM domain instead. Update the single fixed link, the cookie policy check
   and regression tests for that design before serving it.
5. Once the sibling is isolated, host the CRM, configure individual accounts
   and the official Meta integration, validate the CRM on its own, then set
   `VV_WHATSAPP_CRM_ENABLED=true` for the Hub. The launcher fails closed with
   broad or unrecognised Hub cookie domains. Its application check cannot
   protect a direct visit to an already hosted sibling.

At the pinned CRM revision, inbound media mirroring defaults on and writes
attachments to a public storage bucket. Before connecting a business number,
turn off inbound media mirroring for the intended CRM account and verify it
with a test attachment. Retaining customer attachments requires a reviewed
access policy for the CRM's storage and attachment routes.

For an internal pilot, configure invitation-only signup in Supabase Auth.
Invite each operator into the intended CRM workspace and verify that a
nonmember cannot open its conversations.

## Verification

Run `node --test scripts/whatsapp-crm-launch-test.js`. Use a customer editor
and a regular staff account to check the dashboard and direct Hub route.
Verify normal Hub, QR, CRM sign-in and sign-out flows with individual test
accounts. Confirm a CRM member can open the intended inbox and a nonmember
cannot open its conversations. The Hub sends no token, message or customer
details on the launch link.
