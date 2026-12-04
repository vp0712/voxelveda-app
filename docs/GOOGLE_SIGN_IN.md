# Google sign-in and account creation

## Status and scope

This change adds Google Identity Services to the existing Operations Hub web
application and installed PWA. It reuses the current users, permissions, MFA,
HttpOnly cookies, device associations and session lifetimes. It is disabled
until a real Google Web client is configured and the feature flag is enabled.

Existing email/password login remains available. No Google client secret is
required for this ID-token verification flow. No Gmail, Drive or Calendar
access is requested.

The embedded Capacitor Android/iOS WebView is a separate integration. Google
does not permit its OAuth sign-in page inside an application-controlled WebView.
The UI explains that Google sign-in is available in Safari/Chrome; it retains
password sign-in inside the native shell. Opening the browser does not transfer
its login session to the native app. A future native integration needs the
correct platform client and a supported native identity/system-browser flow.

## Google Cloud setup

1. Open [Google Cloud Console](https://console.cloud.google.com/), select an
   existing company project or create a project for Voxel Veda.
2. Open **Google Auth Platform → Branding**. Use **Voxel Veda Operations Hub**
   as the application name, an available monitored support email and a developer
   contact email. Keep the original company logo if adding one.
3. Configure the authorized domain as `voxelveda.com`. Use the actual public
   homepage and policies:
   - Homepage: `https://app.voxelveda.com`
   - Privacy: `https://app.voxelveda.com/privacy`
   - Terms: `https://app.voxelveda.com/terms`
4. For accounts outside a single Google Workspace organization, configure the
   appropriate **External** audience. Follow Google's testing/publishing prompts;
   add test users when the project requires them. An Internal-only audience
   intentionally excludes outside users.
5. Open **Clients → Create client → Web application**. Give it a recognizable
   name such as **Voxel Veda Operations Hub Web**.
6. Add exactly `https://app.voxelveda.com` under **Authorized JavaScript origins**.
   An origin has no `/login` path or trailing application route. Add localhost
   origins only to a development client when local testing is needed.
7. This implementation uses the JavaScript callback with `ux_mode: popup`, then
   submits the credential to its own JSON endpoint. It does **not** use a hosted
   OAuth redirect callback. Leave Authorized redirect URIs empty for this flow;
   do not enter `/api/auth/google/credential` as an OAuth redirect URI.
8. Copy the public **Client ID**, ending in `.apps.googleusercontent.com`.
   Keep any generated Client Secret out of source, frontend code and chat.

Basic identity scopes are sufficient. Do not enable unrelated Google APIs for
this feature. Google's actual consent/branding review requirements depend on
the project's settings; source code tests cannot establish that approval.

## Server configuration

After the reviewed source has been deployed through the repository's existing
release workflow, configure the serving application's environment:

```dotenv
GOOGLE_CLIENT_ID=YOUR_WEB_CLIENT_ID.apps.googleusercontent.com
GOOGLE_AUTH_ENABLED=true
ALLOW_PUBLIC_GOOGLE_REGISTRATION=true
ALLOW_PUBLIC_CUSTOMER_REGISTRATION=false
APP_ORIGIN=https://app.voxelveda.com
```

Replace the whole placeholder with the exact issued Client ID; real Google Web
client IDs normally have a numeric prefix and an opaque suffix. Do not copy a
native Android/iOS client ID into the Web client setting.

| Setting | Behavior |
| --- | --- |
| `GOOGLE_AUTH_ENABLED=false` or absent/invalid Client ID | Google sign-in is unavailable; email/password login remains usable. |
| `GOOGLE_AUTH_ENABLED=true` with a valid Web client ID | Previously linked users can sign in with Google. |
| `ALLOW_PUBLIC_GOOGLE_REGISTRATION=true` | A verified authoritative Google identity can create a viewer account after explicit privacy consent. |
| `ALLOW_PUBLIC_GOOGLE_REGISTRATION=false` or absent | New Google account creation is blocked; linked-user sign-in is independent. |
| `ALLOW_PUBLIC_CUSTOMER_REGISTRATION` | Controls the existing email/password signup route independently. |

The last two settings are deliberately separate. Existing password signup does
not prove mailbox ownership. Its new viewer has no commercial permissions, but
granting those permissions later would rely on an unverified claimed email.
Keep password self-registration disabled until mailbox verification is added.
Google-only registration can be enabled without opening that path. Existing
accounts, invitations and email/password login are unaffected by this choice.

Do not replace the current hosting provider, change DNS or create a second
application. Set these values on the environment that actually serves
`app.voxelveda.com`, then apply them through the existing deployment workflow.

## User journeys

### Existing user with a password

1. Sign in normally and open **Account Security**.
2. Under Google sign-in, enter the current Voxel Veda password. MFA-protected
   accounts must complete fresh security verification.
3. Choose the Google account whose email matches the Voxel Veda account.
4. Future sign-ins can use Google and still complete the app's MFA when required.

An email match alone never attaches Google to an existing account. Linking is
restricted to the user's own cookie session; API tokens, bearer-only credentials
and impersonation cannot manage the connection.

### New customer

Accept the privacy policy on Create Account and choose Google. The server creates
only a `viewer` with no explicit permission grants. Google profile claims cannot
grant staff, administrator, company or commercial access.

Automatic Google signup accepts verified Gmail/Google-hosted Workspace identity.
Google accounts using a third-party email need separate local account ownership
verification and explicit linking. They cannot bypass the email-ownership rule.

New Google-only accounts receive a cryptographically random unusable password,
never a default/shared password. To use password-dependent MFA enrollment,
security changes or native-shell password login, use the existing email password
reset flow to set a password. Email delivery must be configured and verified.

### Disconnect Google

Enter the local password and, when required, complete fresh MFA verification.
Disconnect advances the account security version, invalidates other sessions and
pending proofs, and keeps the current password-proven session. A Google login
started before disconnection cannot create a subsequently usable old-version
session.

## Implementation and safeguards

- `services/googleIdentityService.js` verifies signatures and audience using
  Google's official `google-auth-library`, then checks issuer, expiry, authorized
  party, verified email, subject and nonce. Identity uses Google's stable `sub`.
- A five-minute browser challenge uses an HttpOnly host-only cookie, hashes in
  MySQL, an explicit login/signup/link intent, and atomic single-use consumption.
  Linking challenges also bind to the authenticated account and session.
- Google POST requests enforce the configured app origin even before login.
- `controllers/authController.js` provides the shared post-verification account,
  MFA and session completion path.
- `auth_google_identities` has unique Google-subject and user keys. Transactions
  prevent partially created accounts or replaced connections.
- Password signup, Google signup and administrator invitation creation share a
  database email lock. Existing legacy email duplicates are not silently merged
  or deleted. Account email editing is outside this creation lock.
- Rate limits, payload-size bounds, strict allowed fields and no-store responses
  apply. Tokens and client secrets are not returned in app URLs or logs.
- Certificate retrieval is bounded to eight seconds and no retries; certificate
  outages are distinguished from invalid credentials.
- CSP allows only the needed Google Identity script/style/connect/frame paths.

New Google tables are created idempotently on first Google account operation.
Existing MFA tables gain nullable proof-version columns. Previously outstanding
MFA challenges/pending enrollment without a captured security version must restart;
enrolled authenticators and saved recovery codes remain intact.

## Verification and activation

Automated source verification includes:

```sh
npm ci --ignore-scripts
npm run build
npm audit --omit=dev
node scripts/google-auth-test.js
node scripts/google-auth-ui-test.js
node scripts/mfa-lifecycle-revocation-test.js
node scripts/password-reset-lifecycle-test.js
node scripts/admin-registration-lock-test.js
```

The Google backend suite uses locally signed RSA tokens with the real verifier,
isolated SQL/session fixtures and no external provider requests. UI interaction
tests use controlled DOM/network fixtures. The browser suite runs real entry and
security markup against explicitly mocked GIS/API responses across phone and
desktop widths and light/dark modes; it does not establish real Google consent.

Before production activation verify the actual Google client, audience and origin;
then test an existing linked account, a permitted new account, MFA-required login,
cancel/retry, duplicate email, and disconnect on the real browser. Verify a fresh
database deployment and existing records through the normal release gates. An
OAuth button or a passing mocked test is not evidence of live provider acceptance.

## Primary references

- [Google server-side ID-token verification](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)
- [Google client setup, origins, consent and CSP](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)
- [GIS JavaScript API and nonce](https://developers.google.com/identity/gsi/web/reference/js-reference)
- [OAuth policies and embedded user agents](https://developers.google.com/identity/protocols/oauth2/policies)
