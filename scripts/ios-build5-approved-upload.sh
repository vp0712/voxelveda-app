#!/usr/bin/env bash
# One-time upload only. This never changes an App Store draft or submits review.
set +x
set -euo pipefail

if [[ $# != 1 || ${GITHUB_REPOSITORY:-} != vp0712/voxelveda-app ||
      ${GITHUB_REF:-} != refs/heads/ops/ios-review-draft-inspection-20261202 ||
      ${GITHUB_EVENT_NAME:-} != workflow_dispatch || ${GITHUB_RUN_ATTEMPT:-} != 1 ||
      ! ${GITHUB_RUN_ID:-} =~ ^[1-9][0-9]{0,19}$ || ! ${GITHUB_SHA:-} =~ ^[a-f0-9]{40}$ ]]; then
  echo 'Use the approved upload-only workflow once; reconcile any prior upload before retrying.' >&2
  exit 1
fi
if [[ ${IOS_VERSION:-1.1.2} != 1.1.2 || ${IOS_BUILD:-5} != 5 ||
      ${IOS_BUNDLE:-com.voxelveda.app} != com.voxelveda.app ||
      ${VV_IOS_SOURCE:-2b17030cbc43af37bb0778dea584a3c1697f96a9} != 2b17030cbc43af37bb0778dea584a3c1697f96a9 ||
      ${IOS_RELEASE_NOTES:-Restored the original Voxel Veda app icon.} != 'Restored the original Voxel Veda app icon.' ]]; then
  echo 'This exception authorises only the verified 1.1.2 build 5 and approved icon release notes.' >&2
  exit 1
fi
export IOS_VERSION=1.1.2 IOS_BUILD=5 IOS_BUNDLE=com.voxelveda.app
export VV_IOS_SOURCE=2b17030cbc43af37bb0778dea584a3c1697f96a9
export IOS_RELEASE_NOTES='Restored the original Voxel Veda app icon.'

umask 077
approved_dir=$(mktemp -d "${RUNNER_TEMP:?}/voxel-ios-build5-approved.XXXXXX")
private_dir="$approved_dir/keys"
mkdir "$private_dir"
cleanup() {
  # A killed/timed-out uploader is held for review, never blindly retried.
  python3 - <<'PY'
import json, os
from pathlib import Path
p = Path(os.environ['RUNNER_TEMP']) / 'voxel-ios-app-store-delivery.json'
try:
    receipt = json.loads(p.read_text())
    if receipt.get('run_id') == os.environ.get('GITHUB_RUN_ID') and receipt.get('status') == 'upload_started':
        receipt['status'] = 'upload_uncertain'
        receipt['reason'] = 'UPLOAD_ACCEPTANCE_NOT_CONFIRMED'
        temporary = p.with_suffix('.tmp')
        temporary.write_text(json.dumps(receipt, indent=2) + '\n')
        temporary.replace(p)
except (OSError, ValueError):
    pass
PY
  rm -rf "$approved_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Reuse only the exact reviewed main implementation's key and uploader blocks.
# Do not execute its broad preflight, main dispatch gate or review tail.
git show 2b17030cbc43af37bb0778dea584a3c1697f96a9:scripts/ios-app-store-delivery.sh > "$approved_dir/main-delivery.sh"
python3 - "$approved_dir" "$1" <<'PY'
import hashlib, json, os, plistlib, sys, zipfile
from pathlib import Path

def require(value):
    if not value:
        raise SystemExit('The exact approved artifact, source, identity or prior-upload boundary could not be verified.')

root, ipa = Path(sys.argv[1]), Path(sys.argv[2])
require(ipa.name == 'VoxelVeda.ipa' and ipa.is_file() and not ipa.is_symlink())
proof_path = ipa.with_name('verification.json')
require(proof_path.is_file() and not proof_path.is_symlink())
proof = json.loads(proof_path.read_text())
with ipa.open('rb') as stream:
    digest = hashlib.file_digest(stream, 'sha256').hexdigest()
require(digest == 'ff915cd08b3fef0ce97a39cd04598826208463dc0ea6c53460d9e02950ef08f4')
require(proof.get('sourceCommit') == '2b17030cbc43af37bb0778dea584a3c1697f96a9' and
        proof.get('bundleId') == 'com.voxelveda.app' and proof.get('version') == '1.1.2' and proof.get('build') == '5' and
        proof.get('sha256', {}).get('VoxelVeda.ipa') == digest and
        proof.get('sha256', {}).get('VoxelVeda.xcarchive.zip') == 'b7c384b6fd7c7460daf3ff265059814db04411f36a881c2bcb670136ae313509' and
        all(proof.get(key) is True for key in ('signedArchiveVerified', 'signedIpaVerified', 'productionAPNs', 'appIconVerified')))
require(hashlib.sha256(os.environ['IOS_RELEASE_NOTES'].encode()).hexdigest() ==
        'c4a7abda5a6a8673448d320b7eae773bc0d66f3bad48bc390d97add306fadae1')
receipt = Path(os.environ['RUNNER_TEMP']) / 'voxel-ios-app-store-delivery.json'
require(not receipt.exists() and not receipt.is_symlink())
with zipfile.ZipFile(ipa) as package:
    entries = [name for name in package.namelist() if name.startswith('Payload/') and name.count('/') == 2 and name.endswith('.app/Info.plist')]
    require(len(entries) == 1)
    info = plistlib.loads(package.read(entries[0]))
    require(info.get('CFBundleIdentifier') == 'com.voxelveda.app' and info.get('CFBundleShortVersionString') == '1.1.2' and
            info.get('CFBundleVersion') == '5' and info.get('VoxelVedaNativeSourceCommit') == '2b17030cbc43af37bb0778dea584a3c1697f96a9')

source = (root / 'main-delivery.sh').read_text()
key_start = 'export API_PRIVATE_KEYS_DIR="$private_dir"\n'
key_end = '\nif [[ "$action" != deliver ]]; then\n'
upload_start = 'python3 - "$2" <<\'PY\'\n'
upload_end = '\nPY\npython3 scripts/ios-app-store-review.py submit --wait-seconds 900\n'
require(source.count(key_start) == 1 and source.count(key_end) == 1 and
        source.count(upload_start) == 1 and source.count(upload_end) == 1)
key_code = source.split(key_start, 1)[1].split(key_end, 1)[0]
(root / 'key-setup.sh').write_text(key_start + key_code)
upload_code = source.split(upload_start, 1)[1].split(upload_end, 1)[0]
require("['xcrun', 'altool', '--upload-app', '--type', 'ios'" in upload_code and
        "receipt['status'] = 'upload_accepted'" in upload_code and 'save_receipt()' in upload_code)
compile(upload_code, '<pinned-main-uploader>', 'exec')
(root / 'upload.py').write_text(upload_code)
print('Verified approved run 46996904053 artifact 15668036474: Voxel Veda 1.1.2 (5), exact IPA checksum and signed identity.')
PY

# The prepared team key stays private and is removed by the EXIT cleanup.
source "$approved_dir/key-setup.sh"
command -v xcrun >/dev/null

# This replaces only the broad preflight that rejected the literal draft.
# All App Store calls here are GETs, immediately before the one upload.
GITHUB_OUTPUT= python3 scripts/ios-app-store-review.py status > "$approved_dir/status.json"
python3 - "$approved_dir/status.json" <<'PY'
import json, sys
from pathlib import Path
status = json.loads(Path(sys.argv[1]).read_text())
drafts = status.get('drafts')
if not (status.get('result') == 'STATUS_READ' and status.get('mode') == 'status' and
        status.get('app_id') == '6822991795' and status.get('bundle_id') == 'com.voxelveda.app' and
        status.get('store_version') == '1.1.0' and status.get('highest_build') == '4' and
        isinstance(drafts, list) and len(drafts) == 1 and
        drafts[0].get('id') == '44df1600-abdf-4071-a887-e989378aa256' and
        drafts[0].get('version') in ('1.1.2(5)', '1.1.2') and
        drafts[0].get('state') == 'PREPARE_FOR_SUBMISSION' and
        drafts[0].get('build_attached') is False and drafts[0].get('build') is None):
    raise SystemExit('App Store state changed. No upload was attempted; inspect the existing draft and builds again.')
print('Confirmed the single approved unattached draft and highest existing build 4 using read-only App Store requests.')
PY

# Exactly one official uploader invocation with a durable redacted receipt.
# No review, draft mutation, metadata replacement, build attachment or retry.
python3 "$approved_dir/upload.py" "$1"
