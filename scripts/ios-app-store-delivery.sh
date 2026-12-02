#!/usr/bin/env bash
set -euo pipefail

action=${1:-}
if [[ ${GITHUB_REPOSITORY:-} != vp0712/voxelveda-app || ${GITHUB_REF:-} != refs/heads/ops/ios-review-draft-inspection-20261202 || "$action" != status ]]; then
  echo 'Use the designated read-only App Store draft inspection.' >&2
  exit 1
fi
case "$action" in
  status|preflight|review) [[ $# == 1 ]] ;;
  deliver) [[ $# == 2 && ${GITHUB_RUN_ATTEMPT:-} == 1 && -f "$2" ]] ;;
  *) echo 'Use status, preflight, or deliver with an exact verified IPA.' >&2; exit 1 ;;
esac

umask 077
private_dir=$(mktemp -d "${RUNNER_TEMP:?}/voxel-ios-store.XXXXXX")
trap 'rm -rf "$private_dir"' EXIT
export API_PRIVATE_KEYS_DIR="$private_dir"
export IOS_ASC_PRIVATE_KEY_FILE
IOS_ASC_PRIVATE_KEY_FILE=$(python3 - <<'PY'
import base64
import binascii
import os
from pathlib import Path
import re

key_id = os.environ.get('IOS_ASC_API_KEY_ID', '')
issuer = os.environ.get('IOS_ASC_API_ISSUER_ID', '')
if not re.fullmatch(r'[A-Z0-9]{10}', key_id) or not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', issuer):
    raise SystemExit('Configure the App Store Connect team API Key ID and Issuer ID in GitHub Actions secrets.')
encoded = ''.join(os.environ.get('IOS_ASC_API_PRIVATE_KEY_BASE64', '').split())
if not encoded or len(encoded) > 4096:
    raise SystemExit('Configure the base64 App Store Connect team API private key in GitHub Actions secrets.')
try:
    data = base64.b64decode(encoded, validate=True)
except binascii.Error:
    raise SystemExit('The configured App Store Connect private key is not valid base64.')
if not data.startswith(b'-----BEGIN PRIVATE KEY-----\n') or not data.rstrip().endswith(b'-----END PRIVATE KEY-----'):
    raise SystemExit('Use the PKCS#8 App Store Connect team API .p8 file.')
key = Path(os.environ['API_PRIVATE_KEYS_DIR']) / f'AuthKey_{key_id}.p8'
with key.open('xb') as stream:
    stream.write(data)
print(key)
PY
)
unset IOS_ASC_API_PRIVATE_KEY_BASE64
if ! openssl pkey -in "$IOS_ASC_PRIVATE_KEY_FILE" -pubout 2>/dev/null |
     openssl pkey -pubin -text -noout 2>/dev/null | grep 'ASN1 OID: prime256v1' >/dev/null; then
  echo 'The App Store Connect signing key must be a valid P-256 private key.' >&2
  exit 1
fi

if [[ "$action" != deliver ]]; then
  if [[ "$action" == review ]]; then
    python3 scripts/ios-app-store-review.py submit --wait-seconds 900
  else
    python3 scripts/ios-app-store-review.py "$action"
  fi
  exit 0
fi

# The archive can take several minutes. Check for a conflicting upload again
# immediately before contacting Apple's uploader.
python3 scripts/ios-app-store-review.py preflight
python3 - "$2" <<'PY'
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys

ipa = Path(sys.argv[1])
proof = json.loads(ipa.with_name('verification.json').read_text())
env = os.environ
with ipa.open('rb') as stream:
    actual_hash = hashlib.file_digest(stream, 'sha256').hexdigest()
if (ipa.name != 'VoxelVeda.ipa' or proof.get('sourceCommit') != env.get('VV_IOS_SOURCE') or
    proof.get('bundleId') != env.get('IOS_BUNDLE') or proof.get('version') != env.get('IOS_VERSION') or
    proof.get('build') != env.get('IOS_BUILD') or
    any(proof.get(key) is not True for key in ('signedArchiveVerified', 'signedIpaVerified', 'productionAPNs', 'appIconVerified')) or
    proof.get('sha256', {}).get(ipa.name) != actual_hash):
    raise SystemExit('The IPA must match the verified source, signing, icon and archive evidence.')

result_file = Path(env['RUNNER_TEMP']) / 'voxel-ios-app-store-delivery.json'
receipt = dict(status='upload_started', repository=env['GITHUB_REPOSITORY'], workflow_sha=env['GITHUB_SHA'],
               source_sha=env['VV_IOS_SOURCE'], run_id=env['GITHUB_RUN_ID'], attempt=env['GITHUB_RUN_ATTEMPT'],
               bundle_id=proof['bundleId'], version=proof['version'], build=proof['build'], ipa_sha256=actual_hash,
               notes_sha256=hashlib.sha256(env['IOS_RELEASE_NOTES'].encode()).hexdigest())

def save_receipt():
    temporary = result_file.with_suffix('.tmp')
    temporary.write_text(json.dumps(receipt, indent=2) + '\n')
    temporary.replace(result_file)

save_receipt()

command = ['xcrun', 'altool', '--upload-app', '--type', 'ios', '--file', str(ipa),
           '--apiKey', env['IOS_ASC_API_KEY_ID'], '--apiIssuer', env['IOS_ASC_API_ISSUER_ID'], '--output-format', 'json']
child_env = {k: v for k, v in env.items() if k not in ('GH_TOKEN', 'IOS_RELEASE_NOTES') and not k.startswith('IOS_ASC_')}
with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=child_env, start_new_session=True) as process:
    try:
        stdout, _ = process.communicate(timeout=600)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
        raise SystemExit('Apple upload timed out. Check App Store Connect before attempting another delivery.')
try:
    result = json.loads(stdout)
except (ValueError, UnicodeError):
    result = None
errors = result.get('product-errors', []) if isinstance(result, dict) else []
if process.returncode or not isinstance(result, dict) or not result.get('success-message') or errors != []:
    codes = [str(error.get('code')) for error in errors if isinstance(error, dict) and
             re.fullmatch(r'-?[0-9]{1,10}', str(error.get('code', '')))] if isinstance(errors, list) else []
    receipt['status'] = 'upload_rejected' if codes else 'upload_uncertain'
    receipt['provider_codes'] = codes
    save_receipt()
    summary = ' Provider codes ' + ', '.join(codes) + '.' if codes else ''
    raise SystemExit('Upload acceptance was not confirmed. Check App Store Connect before attempting another delivery.' + summary)
receipt['status'] = 'upload_accepted'
save_receipt()
print('Apple accepted the signed IPA for processing.')
PY
python3 scripts/ios-app-store-review.py submit --wait-seconds 900
python3 - <<'PY'
import json
import os
from pathlib import Path

path = Path(os.environ['RUNNER_TEMP']) / 'voxel-ios-app-store-delivery.json'
receipt = json.loads(path.read_text())
receipt['status'] = 'submitted_for_review'
temporary = path.with_suffix('.tmp')
temporary.write_text(json.dumps(receipt, indent=2) + '\n')
temporary.replace(path)
PY
