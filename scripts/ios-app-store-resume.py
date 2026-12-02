#!/usr/bin/env python3
"""Bind a review-only restart to the original verified, accepted Apple upload."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess


def require(condition):
    if not condition:
        raise SystemExit('Review recovery requires this repository’s accepted upload receipt and the original release notes.')


def validate(run, receipt, env):
    repository = 'vp0712/voxelveda-app'
    run_id = env['SOURCE_DELIVERY_RUN']
    require(run.get('event') == 'workflow_dispatch' and run.get('status') == 'completed' and
            str(run.get('id')) == run_id and run.get('head_branch') == 'main' and
            run.get('path') == '.github/workflows/ios-signed-build.yml' and
            run.get('repository', {}).get('full_name') == repository and
            run.get('head_repository', {}).get('full_name') == repository)
    require(receipt.get('status') in ('upload_accepted', 'submitted_for_review') and
            receipt.get('repository') == repository and receipt.get('run_id') == run_id and
            receipt.get('attempt') == '1' and receipt.get('bundle_id') == 'com.voxelveda.app' and
            receipt.get('workflow_sha') == run.get('head_sha'))
    require(all(isinstance(receipt.get(key), str) and re.fullmatch(r'[0-9a-f]{40}', receipt[key])
                for key in ('workflow_sha', 'source_sha')) and
            re.fullmatch(r'[0-9a-f]{64}', receipt.get('ipa_sha256', '')))
    notes = env.get('IOS_RELEASE_NOTES', '')
    require(notes.strip() and hashlib.sha256(notes.encode()).hexdigest() == receipt.get('notes_sha256'))
    version, build = receipt.get('version', ''), receipt.get('build', '')
    require(re.fullmatch(r'(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}', version) and
            re.fullmatch(r'[1-9][0-9]{0,8}', build))
    return version, build


def main():
    env = os.environ
    root = Path(env['RUNNER_TEMP'])
    run = json.loads((root / 'voxel-ios-origin-run.json').read_text())
    receipt = json.loads((root / 'voxel-ios-origin-receipt' / 'voxel-ios-app-store-delivery.json').read_text())
    version, build = validate(run, receipt, env)
    subprocess.run(['git', 'merge-base', '--is-ancestor', receipt['workflow_sha'], env['GITHUB_SHA']], check=True)
    subprocess.run(['git', 'merge-base', '--is-ancestor', receipt['source_sha'], receipt['workflow_sha']], check=True)
    with Path(env['GITHUB_ENV']).open('a') as stream:
        stream.write(f'IOS_VERSION={version}\nIOS_BUILD={build}\n')
    print(f'Confirmed previous Apple upload for Voxel Veda {version} ({build}).')


if __name__ == '__main__':
    main()
