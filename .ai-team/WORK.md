# Current task

## Google sign-in and account audit · 5 December 2026

- Goal: audit Voxel Veda Operations Hub using Vibe Coder, Color Designer and CodeRabbit, and add Google account creation/sign-in.
- Baseline `0c73a2efc3d492c20efa2cffb982233902edee07`; coordinator `/root` integrates `fix/google-auth-app-audit-20261205`.
- Owners: `vv_ui` entry/security UI and DOM/browser fixtures; `google_auth_research` official provider research and real-verifier regression; `vv_review` MFA/reset lifecycle, administrator signup serialization and independent review; coordinator Google API/session integration, shared files, source delivery and verification.
- Implemented browser/PWA GIS, explicit password-proven linking, independent verified-Google signup flag, one-time browser-bound challenges, shared account/MFA/session gates, serialized account creation, lifecycle revocation fixes and patched qs dependency.
- User confirmed no Google Web client exists and requested setup steps. See `docs/GOOGLE_SIGN_IN.md`; no real provider acceptance or native Google sign-in claimed.
- CodeRabbit 0.9.8 installed, but agent login is blocked by `environment_unsupported`; independent review is recorded separately. No CodeRabbit review ran.
- Current verification: all 112 application regression scripts pass; syntax passes across 532 JavaScript files; the secret scan passes across 1,443 repository text files; production dependency audit reports zero known vulnerabilities. Focused backend/DOM/lifecycle/concurrency tests and final independent review pass. Remote browser/CI and real Google-client acceptance remain separate pending evidence. No production credentials, records, settings or release marker changed.
- Draft PR #371 persists the source. Initial candidate `d0eb74d259db5d5c832722f14d33603ba43c23b4` passed all 11 non-release checks, including MySQL, Android and iOS source gates; UTC, Melbourne and packaged-source builds and the 16 existing entry layouts passed within release CI. The new Google browser fixture timed out waiting for page-wide network silence before its first assertion. The follow-up uses bounded control/API readiness, strict single SDK/challenge/submission assertions and request diagnostics; the original pending request is not yet established.
- Google browser verification now has its own early job, with a mandatory dependency-result check preserving failure propagation to `application-release`. Every other release step remains intact; no duplicate Google browser run or weakened functional assertion. The next candidate run is the execution evidence for this fixture/workflow repair.

## Operations Hub review and refinement · 27 November 2026

- Coordinator `/root` owns integration in `codex/operations-hub-focus`, based on live web revision `0789e82898a84ae6b7d946e9c79a9a1ed8b370f4`.
- `vv-ui` refined register, profile, notification and QR presentation; `vv-mobile` implemented the staff home; `backend-restore` implemented the scoped approvals aggregate; `vv-reviewer` checked account ownership, live break labelling and priority-card visibility. The coordinator applied the review fixes.
- Local browser evidence is in `/workspace/vv-operations-hub-evidence`. The 390px and 1440px dashboard comparisons use the same authenticated synthetic identity and fixture records. Chromium verified the notification panel, profile focus return, approval dialog, successful and empty approval states, and failed-count handling at both widths.
- The local Chromium gates passed 210 sidebar cases, 36 companion cases, 28 chart comparisons and 70 populated internal page cases. The staff, invoice folders, procurement import and action dialog browser gates passed. UTC and Melbourne production-style suite runs passed all 105 scripts.
- Production remains on the baseline revision. This change was verified with synthetic records, browser camera fixtures and an isolated workspace. Authenticated production and physical-device journeys remain unverified.

## Team setup history

Set up the attached Voxel Veda AI development team in the actual application
repository, retain the project's instructions, verify installed roles/plugins and
perform parallel specialist inspection with honest runtime-discovery evidence.

| Outcome | Owner | Status | Evidence | Next action or blocker |
| --- | --- | --- | --- | --- |
| Coordinate setup and preserve project | Main conversation `/root` | Setup verified locally; standalone CLI activation requires sign-in | Repository `/workspace/voxelveda-app`; origin `https://github.com/vp0712/voxelveda-app`; base `75ee8ffc0b46077a2a9de488d566ca8f0bc0f0ab`; setup branch `setup-voxel-veda-ai-team-20261122` | Current Git history and PR checks are authoritative for repository persistence; restore standalone CLI authentication for automatic discovery. |
| Install Codex team | Coordinator | Verified | Supplied `install-team.py`: dry run 824 files, install exit 0, original `--check` passed, repeat dry run 0 files before editing this log | 84 roles: 72 `ecc-*`, 12 `vv-*`; no model/permission overrides. |
| Preserve reference recipes | Coordinator | Verified | 328 `SKILL.md` recipes; 823 original payload files match the supplied manifest | 822 immutable hashes and the owned AGENTS block remain checked by `setup/verify-setup.py`; only this log is mutable. |
| Install native ECC | Coordinator | Installed/enabled | Codex `0.172.0-alpha.2`; `codex plugin list` confirms `ecc@ecc` 2.2.3 installed, enabled; native marketplace revision `4adeee6732a12d1540f49a4d50a38ce8c97f9a53` | Local plugin activation is distinct from provider execution and hook trust. |
| Actual planner inspection | `/root/vv_planner` using installed `vv-planner` | Completed | [Planner report](evidence/discovery-planner.md): application entry points and verification path, concrete source references | Explicit manual role-file loading through available native host tools; parent model inherited. |
| Independent reviewer inspection | `/root/vv_reviewer` using installed `vv-reviewer` | Completed | [Reviewer report](evidence/discovery-reviewer.md): entry points, security/CI/setup risks and file references | Both workers ran in parallel and returned results; each owned only its separate evidence file. |
| Native automatic custom-role discovery | Standalone Codex CLI | Blocked by sign-in | Actual read-only `codex exec` failed before spawning children: access token could not refresh after logout/account switch; model endpoint returned 401 | Restore this CLI with normal secure `codex login`, then open this repository in a fresh session and rerun the discovery request in `setup/README.md`. No credentials in chat; no trust/sandbox bypass. |
| Existing application syntax | Coordinator | Passed | Actual `node scripts/check-syntax.js` passed all 482 JavaScript files, including the two new verification scripts | Default sandbox nested Node spawn had EPERM; permitted execution passed. |
| Reference/scanner compatibility | `/root/vv_security_setup` using `vv-security`; independent `/root/vv_reviewer` review | Passed | 13 exact public example assignments in 8 immutable files pinned by raw SHA-256, line and finding kind; actual full scan passed over 1,380 text files before final documentation | Changed bytes, new references, application sources, all credential signatures and original assignment classes remain covered. No blanket path exclusions. |
| Application regression dependencies | Coordinator | Passed | Locked `npm ci --ignore-scripts` completed with a workspace-owned cache after the default home cache was unavailable | Package and lock files unchanged. |
| UTC build and regression suite | Coordinator | Passed | `TZ=UTC npm run build`: 482 syntax files and 103 regression scripts | Fixture checks only; no real provider/customer/staff messages. |
| Melbourne production-style build | Coordinator | Passed | `TZ=Australia/Melbourne NODE_ENV=production MALWARE_SCANNER_REQUIRED=true OBJECT_STORAGE_PROVIDER=s3 EMAIL_PRIMARY_TRANSPORT=resend PDF_EMAIL_TRANSPORT=resend RESEND_API_KEY=synthetic-ci-no-provider-access npm run build`: 482 syntax files and 103 regression scripts | The API key above is a deliberately synthetic test value; no provider access. |
| Independent integration review | `/root/vv_reviewer` | Completed; no blocking finding | [Post-integration evidence](evidence/discovery-reviewer.md): all 8 hashes/13 pins and 822 immutable files independently matched the original attachment | CI adds focused setup integrity; native authentication remains an activation prerequisite. |

## Resume notes

## Verified setup context

- Verified on 22 November 2026. Runtime Python is 3.12.14 and Node is 24.22.3.
- The original attachment installer is at
  `/workspace/voxel-veda-team-package/voxel-veda-ai-team/install-team.py`.
- ZIP SHA-256: `0e93ffdc7b181d5c1c74724706cbf1ef51c07e8f40402c98208ce6a276d7c3c9`.
- Installer SHA-256: `a04d7d75d088ca0e5e3d51eaacd16219c032ffecca7c3744b2a03ae555c5e23c`.
- Only `--client codex` was selected. Claude Code was not installed or activated.
- No previous native ECC or full manual/sync installation was found in the
  inspected project and client directories. Existing built-in skills/plugins were retained.
- Native plugin marketplace/add/list commands succeeded through the installed
  Codex client. Its optional remote catalog also warned `451 no_biscuit_no_service`;
  this does not negate the verified local ECC installation.
- The current collaboration host has no typed custom-agent-role selector. Its
  actual worker identities are documented above, with explicit installed role
  loading. Automatic registry discovery and native hook execution remain unverified.
- The user explicitly deferred native activation on 22 November 2026. The offered
  secure device-login attempt was cancelled without replacing credentials. Continue
  using the available host workers with explicit installed-role loading; do not
  reopen sign-in until the user requests activation.
- The final actual source scan passed across 1,381 text files; the strict example
  regression and Git-less packaged-source/security-boundary checks passed. Original
  upstream whitespace in the pinned VideoDB reference is retained byte-for-byte;
  coordinator-owned files pass the scoped whitespace check.
- The original root README and application policies remain authoritative. Current
  sidebar/charts/logo, operational records, Banking/ERP retirement and weekly
  registered-recipient/actual-work-only email policies are unchanged by this setup.

## Installer collision handling

The supplied installer manages its initial empty `WORK.md` template as a fixed
payload file. The original strict `--check` passed before this required state log
was populated. Reinstallation or that strict check after editing this log reports
a content collision. Both template and required current-state purpose were inspected;
preserve this state rather than overwrite it with an empty template. The portable
`python3 .ai-team/setup/verify-setup.py` validates every other immutable payload file,
role/reference counts and the owned AGENTS block while keeping this log mutable.

## Resume notes

Inspect current Git history and changes before editing. The setup was created on
`setup-voxel-veda-ai-team-20261122` for the normal repository review workflow. The coordinator
owns shared files, `WORK.md`, setup verification/provenance and regression-suite
integration. The security specialist's three files are frozen and reviewed. Local
focused checks, both builds and independent review passed. Setup integrity is also
defined in `.github/workflows/ai-team-setup.yml`; this job does not claim native
provider execution. The setup commit and PR carry repository persistence/CI results.
Do not alter the release marker or deploy the application for this setup task.

For subsequent user outcomes, this main conversation coordinates the relevant `vv-*`
specialists, starting with at most four concurrent workers, inheriting the parent
model and assigning one writer per file area. Integrate changes, run task-appropriate
checks, obtain independent review and record observed results here. Use matching
`ecc-*` specialists/recipes when their dependencies actually fit this application.

## Mobile entry, session and device notices

- Baseline `46ecf4965a168f5b89b8273e272a1ac2dc101b49`. The coordinator integrates the `vv-ui`, `vv-mobile`, `vv-security`, `vv-notifications` and `vv-qa` assignments on `feature/mobile-entry-device-notices`.
- Fixed ordinary 96-hour sessions, shorter access and privileged assurance, UI surfaces, retained sidebar and chart behaviour, device opt-ins, verified release notices and recipient-scoped AI Team activity.
- Local evidence includes UTC and Melbourne regression builds, responsive Chromium sign-in and chart comparisons, real MySQL delivery/session checks and simulated provider/device behaviour. Setup and signing requirements are in [Device notices](../docs/DEVICE_NOTICES.md).
- Pending activation requires reviewed deployment, provider and producer configuration, signed push-enabled mobile builds and receipt checks on enrolled test devices.

## iPhone foreground inventory alerts

- The owner verified a real inventory alert in the existing bell and foreground card on iPhone. The current native shell suppresses foreground iOS banners.
- The coordinator integrates the iOS notification router and its web bridge on `fix/ios-inventory-foreground-push-20261201`. Inventory requests the system banner, Notification Centre and sound when the app is open. The web bridge retains the foreground card on older builds.
- Verify the native source build and existing tap paths, then prepare the checked build with the existing distribution identity. Verify foreground and locked delivery separately on the physical iPhone using a new qualifying event in each state.

## Inventory alert previews and quantity changes

- Baseline `4df7f86d2cdbcb3ef70b3bbefac43a3e769dd06c`. The user confirmed real system banners in foreground and on the Lock Screen on iOS 1.1.1 (4), then requested action, item and actor in the preview and pushes for every actual quantity change.
- The coordinator integrates the inventory writer, existing delivery worker and older client presentation on `fix/inventory-push-preview-20261202`. The preview uses the audited user's saved display name. Quantities and batch references stay in the authenticated inbox.
- Focused inventory, notification and Chromium checks passed. Verify the release and authenticated MySQL suites for the candidate and merged source, then deploy through the existing Railway marker. Physical receipt of the new preview requires a fresh inventory event on the enrolled iPhone.

## Longer Operations Hub sign-in

- Baseline `872f94bf60c367ee4cd0925cd5ed158019652082`. The user confirmed a 30-day sign-in window for Staff and Owner/Admin accounts.
- The coordinator owns issuance and release on `fix/longer-operations-login-20261202`. A verified admin sign-in requires completed MFA and an enrolled account. Short access and step-up, stored existing expiries and revocation still apply.
- Run the HTTP authentication lifecycle, application and MySQL gates. Deploy through the existing Railway release marker after exact merged checks.

## Voxel Veda iOS icon and App Review workflow

- Baseline `9fcfde88ceb1bf00329a70ef81de1682a4cdc2fb`. The published Australian listing and the checked-in Xcode AppIcon had the Capacitor placeholder.
- Restore the unchanged original branding as a 1024 px iOS asset and verify the compiled icon on both simulator and device builds. The coordinator integrates the existing Apple identity and an explicit `submit-for-review` workflow operation.
- Verify the signed archive with the existing Apple distribution identity. Use read-only Apple API status to confirm version and build numbers. First live App Review submission and publication are separate from code, Apple credentials and artifact checks.
