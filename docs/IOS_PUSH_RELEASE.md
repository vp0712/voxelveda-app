# iOS push release

Use the existing `com.voxelveda.app` listing and its Apple Developer team. The
**Prepare existing-identity signed iOS archive** workflow creates an App Store
distribution archive, an IPA and verification metadata on GitHub's macOS
runner. A selected native release can also upload the verified build, submit it
to Apple Review and publish automatically after approval.

## Owner setup

1. In Apple Developer, open **Certificates, Identifiers & Profiles**. Under
   **Identifiers**, find the existing explicit App ID for `com.voxelveda.app`
   and verify that **Push Notifications** is enabled. Record the Apple Developer
   Team ID. An Account Holder or Admin must manage distribution signing assets.
2. Use a valid **Apple Distribution** certificate and its matching private key
   from this team. Export them in a password-protected `.p12` and record the
   leaf certificate's SHA-256. If only a downloaded `.cer` is available, obtain
   the matching private key from its custodian. If the team needs a new Apple
   Distribution certificate, the owner can submit a CSR and retain its private
   key securely while leaving existing certificates active.
3. In **Profiles**, create or download an **App Store Connect** distribution
   profile for that explicit App ID and select the same Apple Distribution
   certificate. Create a fresh profile after enabling Push Notifications.
4. In App Store Connect, open the existing Voxel Veda record. Verify the intended
   marketing version and the highest uploaded build number, including TestFlight.
   `store-status` reads these values when the App Store Connect API keys are
   configured. `artifact-only` uses the owner-provided version and build floor.
5. Add the following values in the repository's secure **Settings → Secrets and
   variables → Actions** page. Keep them out of chat, source and workflow inputs.

   | Secret | Value |
   | --- | --- |
   | `IOS_DISTRIBUTION_P12_BASE64` | Base64 of the complete password-protected `.p12` file |
   | `IOS_DISTRIBUTION_P12_PASSWORD` | The `.p12` export password |
   | `IOS_APP_STORE_PROFILE_BASE64` | Base64 of the complete `.mobileprovision` file |

The non-secret certificate fingerprint can be read with
`openssl x509 -in distribution.cer -inform DER -noout -fingerprint -sha256`
for a DER `.cer`. GitHub consumes each base64 value as plain text. Store any
local base64 copies with the same protections as their original files.
Save the Team ID and fingerprint as the GitHub repository variables
`IOS_APPLE_TEAM_ID` and `IOS_DISTRIBUTION_CERTIFICATE_SHA256` to reuse them for
later builds, or supply them when triggering a release.

## Build and verify

- Select `preflight` to exercise source synchronisation and signing rules with
  synthetic data, then compile an unsigned Release build against the iOS device
  SDK. This mode works before signing credentials are configured.
- On checked `main`, select `artifact-only` with the non-secret Team ID,
  certificate fingerprint, intended three-part marketing version, intended
  positive build number, verified store version and verified highest build.
  Use a build number higher than the verified one. The archive uses the
  existing release source behind a marker-only deployment commit where
  applicable.
- The runner pins Xcode 26.6 and verifies its iOS device SDK. It checks the
  selected distribution profile, certificate, team, complete bundle identity,
  production APNs entitlement, original Voxel Veda launcher icon, version and source in both signed
  outputs. Download `VoxelVeda.ipa`, `VoxelVeda.xcarchive.zip` and
  `verification.json` from the Actions artifact. It contains only the signed
  outputs and verification metadata.
- Use an authorised App Store Connect upload path for the signed IPA and wait
  for processing in the existing app. Select the processed build in TestFlight
  and record its version, build and tester group. An App Store distribution
  IPA is for upload and is not a direct-install build.

## Submit a new native release from GitHub

Use the existing **App Store Connect → Users and Access → Integrations → App
Store Connect API** team key with App Manager access, or ask an account admin
to create a dedicated team key with that role. Save the key ID, issuer UUID and base64 of the
complete `.p8` file as GitHub Actions secrets `IOS_ASC_API_KEY_ID`,
`IOS_ASC_API_ISSUER_ID` and `IOS_ASC_API_PRIVATE_KEY_BASE64`. These credentials
are separate from the team's APNs key and distribution certificate. The
`store-status` operation verifies App Store Connect access through a read-only
request.

On checked `main`, select `submit-for-review` in **Actions → Prepare
existing-identity signed iOS archive → Run workflow**. Supply the next marketing
version, a build number higher than the existing uploads, and the text for
**What's New**. GitHub checks the version and build in App Store Connect, signs
and checks the new IPA, uploads it, selects the processed build and sends the
existing app's version to Apple Review. The release is set to publish after
Apple approves it. Use `artifact-only` when preparing a build for TestFlight.

The release requires the applicable App Store metadata, age rating, privacy
answers, export compliance and App Review access. Complete any missing fields
in App Store Connect using the actual app configuration. If a build upload or
submission has an uncertain result, check its current state in App Store
Connect before starting another delivery. When the workflow has an accepted
upload receipt but processing or metadata delayed review, run `resume-review`
with its original Actions run ID and the same release notes. It verifies the
existing upload and resumes review without uploading again. Existing drafts
containing unrelated items require review in App Store Connect.

The iOS launcher and Store icon are packaged in Xcode's `AppIcon` asset.
Changing the icon of a published app takes a new version and Apple Review.
Backend-only changes that use the deployed Operations Hub can ship through the
website's existing release process.

## Verify APNs on iPhone

Configure the production APNs key securely on the existing service as
`DEVICE_PUSH_APNS_KEY_ID`, `DEVICE_PUSH_APNS_TEAM_ID` and
`DEVICE_PUSH_APNS_PRIVATE_KEY`. The key must authorise the existing bundle
ID. Use production APNs for TestFlight. Review worker activation and device
enrolment in [Device notices](DEVICE_NOTICES.md).

Install the push-enabled TestFlight build on an authorised iPhone. Enable the
intended notice preference, send one scoped test, and record the actual iOS
device/build, lock-screen receipt, warm and cold tap behaviour, any sign-in
requirement, and the authorised destination. Track App Store Connect processing,
provider acceptance and physical delivery as separate evidence.

[Apple upload requirements](https://developer.apple.com/news/upcoming-requirements/) ·
[Apple distribution roles](https://developer.apple.com/help/account/certificates/certificates-overview/) ·
[App Store provisioning profiles](https://developer.apple.com/help/account/provisioning-profiles/create-an-app-store-provisioning-profile/) ·
[App Store Connect upload options](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) ·
[Apple app icon requirements](https://developer.apple.com/help/app-store-connect/manage-app-information/add-an-app-icon/) ·
[Apple App Review submissions](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-app/) ·
[Apple automatic release option](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/select-an-app-store-version-release-option/) ·
[GitHub runner toolset](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-Readme.md)
