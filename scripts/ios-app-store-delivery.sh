#!/usr/bin/env bash
set -euo pipefail

action=${1:-}
if [[ ${GITHUB_REPOSITORY:-} != vp0712/voxelveda-app || ${GITHUB_REF:-} != refs/heads/ops/ios-review-draft-inspection-20261202 ]]; then
  echo 'Use the designated App Store draft workflow.' >&2
  exit 1
fi
case "$action" in
  status) [[ $# == 1 ]] ;;
  normalize-approved-draft) [[ $# == 1 && ${GITHUB_RUN_ATTEMPT:-} == 1 ]] ;;
  *) echo 'Only read-only inspection and the approved one-time draft correction are supported here.' >&2; exit 1 ;;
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

python3 scripts/ios-app-store-review.py "$action"
