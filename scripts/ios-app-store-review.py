#!/usr/bin/env python3
"""Bounded App Store Connect release helper for the existing Voxel Veda app.

status/preflight are GET-only. submit is an explicitly selected mutation mode.
No uploads, reviewer credentials, compliance declarations or App Store release
requests are created here. AFTER_APPROVAL requests release only after Apple
approves the version; a submitted review is not approval or public availability.

Official schemas checked 2026-12-02:
https://developer.apple.com/documentation/appstoreconnectapi/get-v1-builds
https://developer.apple.com/documentation/appstoreconnectapi/post-v1-appstoreversions
https://developer.apple.com/documentation/appstoreconnectapi/patch-v1-appstoreversions-_id_
https://developer.apple.com/documentation/appstoreconnectapi/post-v1-reviewsubmissions
https://developer.apple.com/documentation/appstoreconnectapi/post-v1-reviewsubmissionitems
https://developer.apple.com/documentation/appstoreconnectapi/patch-v1-reviewsubmissions-_id_
"""

import argparse
import base64
import datetime
import json
import os
import pathlib
import re
import ssl
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

ORIGIN = "https://api.appstoreconnect.apple.com"
APP_ID = "6822991795"
BUNDLE = "com.voxelveda.app"
MAX_BYTES = 2 * 1024 * 1024
MAX_PAGES = 10
REVIEW_STATES = {"READY_FOR_REVIEW", "WAITING_FOR_REVIEW", "IN_REVIEW",
                 "UNRESOLVED_ISSUES", "CANCELING", "COMPLETING", "COMPLETE"}
SUBMITTED_STATES = {"WAITING_FOR_REVIEW", "IN_REVIEW", "COMPLETING", "COMPLETE"}
PUBLISHED_STATES = {"READY_FOR_SALE", "READY_FOR_DISTRIBUTION"}
EDITABLE_STATES = {"PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW"}


class Failure(Exception):
    def __init__(self, code, **safe):
        super().__init__(code)
        self.code, self.safe = code, safe


def require(condition, code="APPLE_RESPONSE_INVALID", **safe):
    if not condition:
        raise Failure(code, **safe)


def version(value):
    # App Store's observed legacy display x.y.z(n) is recognised explicitly.
    # Do not extract arbitrary digits from an unexpected marketing string.
    require(isinstance(value, str), "VERSION_INVALID")
    match = re.fullmatch(r"(0|[1-9]\d{0,4})(?:\.(0|[1-9]\d{0,4}))?(?:\.(0|[1-9]\d{0,4}))?(?:\(([1-9]\d{0,9})\))?", value)
    require(match is not None, "VERSION_INVALID")
    return tuple(int(match[i] or "0") for i in (1, 2, 3))


def canonical_version(value):
    return ".".join(str(part) for part in version(value))


def build_number(value):
    require(isinstance(value, str) and re.fullmatch(r"[1-9]\d{0,9}", value), "BUILD_INVALID")
    return int(value)


def identifier(value):
    require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9-]{1,100}", value))
    return value


def resource(value, kind):
    require(isinstance(value, dict) and value.get("type") == kind)
    identifier(value.get("id"))
    require(isinstance(value.get("attributes"), dict))
    return value


def relation(value, name, kind, nullable=False):
    relationships = value.get("relationships")
    require(isinstance(relationships, dict) and isinstance(relationships.get(name), dict))
    require("data" in relationships[name])
    data = relationships[name]["data"]
    if data is None and nullable:
        return None
    require(isinstance(data, dict) and data.get("type") == kind)
    return identifier(data.get("id"))


def date(value):
    require(isinstance(value, str), "APPLE_DATE_INVALID")
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        require(parsed.utcoffset() is not None, "APPLE_DATE_INVALID")
        return parsed
    except ValueError:
        raise Failure("APPLE_DATE_INVALID") from None


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def p1363(der):
    """Decode a short P-256 ECDSA DER signature without third-party modules."""
    require(isinstance(der, bytes) and 8 <= len(der) <= 72 and der[0] == 0x30 and der[1] == len(der) - 2,
            "JWT_SIGN_FAILED")
    offset, values = 2, []
    for _ in range(2):
        require(offset + 2 <= len(der) and der[offset] == 2, "JWT_SIGN_FAILED")
        size = der[offset + 1]
        part = der[offset + 2:offset + 2 + size]
        require(1 <= size <= 33 and len(part) == size and not part[0] & 0x80, "JWT_SIGN_FAILED")
        if size > 1 and part[0] == 0:
            require(part[1] & 0x80, "JWT_SIGN_FAILED")
            part = part[1:]
        require(len(part) <= 32 and int.from_bytes(part, "big") > 0, "JWT_SIGN_FAILED")
        values.append(part.rjust(32, b"\0"))
        offset += size + 2
    require(offset == len(der), "JWT_SIGN_FAILED")
    return b"".join(values)


class Auth:
    def __init__(self, env):
        self.key_id = env.get("IOS_ASC_API_KEY_ID", "").strip()
        issuer = env.get("IOS_ASC_API_ISSUER_ID", "").strip()
        require(re.fullmatch(r"[A-Z0-9]{10}", self.key_id) is not None, "ASC_KEY_ID_INVALID")
        try:
            require(str(uuid.UUID(issuer)) == issuer.lower(), "ASC_ISSUER_INVALID")
        except ValueError:
            raise Failure("ASC_ISSUER_INVALID") from None
        self.issuer = issuer
        self.path = pathlib.Path(env.get("IOS_ASC_PRIVATE_KEY_FILE", ""))
        try:
            mode = self.path.lstat()
            require(stat.S_ISREG(mode.st_mode) and mode.st_size <= 32768 and
                    mode.st_mode & (stat.S_IRWXG | stat.S_IRWXO) == 0, "ASC_KEY_FILE_UNSAFE")
            require(self.path.read_bytes().strip().startswith(b"-----BEGIN PRIVATE KEY-----"),
                    "ASC_KEY_FORMAT_INVALID")
        except OSError:
            raise Failure("ASC_KEY_FILE_UNAVAILABLE") from None
        # Public-key DER proves the expected P-256 curve without printing key data.
        public = self.openssl(["pkey", "-in", str(self.path), "-pubout", "-outform", "DER"])
        require(public.startswith(bytes.fromhex("3059301306072a8648ce3d020106082a8648ce3d03010703420004")) and
                len(public) == 91, "ASC_KEY_CURVE_INVALID")

    @staticmethod
    def openssl(arguments, data=None):
        try:
            result = subprocess.run(["openssl", *arguments], input=data, capture_output=True,
                                    check=False, timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            raise Failure("JWT_SIGN_FAILED") from None
        require(result.returncode == 0, "JWT_SIGN_FAILED")
        return result.stdout

    def token(self):
        now = int(time.time())
        header = b64(json.dumps({"alg": "ES256", "kid": self.key_id, "typ": "JWT"},
                               separators=(",", ":")).encode())
        claims = b64(json.dumps({"iss": self.issuer, "iat": now - 5, "exp": now + 295,
                                "aud": "appstoreconnect-v1"}, separators=(",", ":")).encode())
        signing = (header + "." + claims).encode()
        signature = self.openssl(["dgst", "-sha256", "-sign", str(self.path)], signing)
        return signing.decode() + "." + b64(p1363(signature))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def api_url(path):
    require(isinstance(path, str) and len(path) <= 8192, "API_ORIGIN_REJECTED")
    url = urllib.parse.urljoin(ORIGIN, path)
    parts = urllib.parse.urlsplit(url)
    require(parts.scheme == "https" and parts.netloc == "api.appstoreconnect.apple.com" and
            not parts.fragment and parts.path.startswith("/v1/") and
            not re.search(r"%(?:2e|2f|5c)", parts.path, re.I) and
            not any(part in (".", "..") for part in parts.path.split("/")), "API_ORIGIN_REJECTED")
    return url


class API:
    def __init__(self, auth, writable=False, opener=None, sleep=time.sleep):
        self.auth, self.writable, self.sleep = auth, writable, sleep
        context = ssl.create_default_context()
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.opener = opener or urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))

    def request(self, method, path, body=None, empty=False):
        require(method in ("GET", "POST", "PATCH"), "METHOD_REJECTED")
        require(method == "GET" or self.writable, "READ_ONLY_MODE")
        url, attempts = api_url(path), 3 if method == "GET" else 1
        for attempt in range(attempts):
            encoded = None if body is None else json.dumps(body, separators=(",", ":"), allow_nan=False).encode()
            req = urllib.request.Request(url, data=encoded, method=method, headers={
                "Authorization": "Bearer " + self.auth.token(), "Accept": "application/json",
                "Content-Type": "application/json", "User-Agent": "VoxelVeda-Release/1"})
            try:
                with self.opener.open(req, timeout=20) as response:
                    status = response.status
                    require(api_url(response.geturl()) == url, "API_REDIRECT_REJECTED")
                    data = response.read(MAX_BYTES + 1)
                    require(len(data) <= MAX_BYTES, "APPLE_RESPONSE_TOO_LARGE")
                    require(status == (200 if method in ("GET", "PATCH") else 201) or empty and status == 204,
                            "APPLE_STATUS_INVALID")
                    if empty and status == 204:
                        require(not data, "APPLE_RESPONSE_INVALID")
                        return None
                    require(response.headers.get_content_type() == "application/json", "APPLE_CONTENT_TYPE_INVALID")
                    try:
                        parsed = json.loads(data, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
                    except (ValueError, UnicodeError):
                        raise Failure("APPLE_RESPONSE_INVALID") from None
                    require(isinstance(parsed, dict) and "data" in parsed, "APPLE_RESPONSE_INVALID")
                    return parsed
            except urllib.error.HTTPError as error:
                if method == "GET" and error.code in (408, 429, 500, 502, 503, 504) and attempt + 1 < attempts:
                    self.sleep(1 + attempt)
                    continue
                if method != "GET" and (error.code == 408 or error.code >= 500):
                    raise Failure("WRITE_OUTCOME_UNCERTAIN", http_status=error.code) from None
                # Never print Apple's free-text errors: these can repeat review
                # contacts, credentials, request data or other private metadata.
                codes = []
                provider_denied_permission = False
                try:
                    payload = json.loads(error.read(MAX_BYTES + 1))
                    for item in payload.get("errors", [])[:10]:
                        code = item.get("code")
                        if isinstance(code, str) and re.fullmatch(r"[A-Z0-9_.-]{1,100}", code):
                            codes.append(code)
                        detail = str(item.get("detail", "")).lower()
                        if "does not allow this request" in detail or "does not have permission" in detail:
                            provider_denied_permission = True
                except (ValueError, UnicodeError, AttributeError):
                    pass
                parts = urllib.parse.urlsplit(url).path.strip("/").split("/")
                resources = {"apps", "appStoreVersions", "appStoreVersionLocalizations", "reviewSubmissions",
                             "reviewSubmissionItems", "appStoreReviewDetail", "appScreenshotSets", "builds", "items"}
                action = next((part for part in reversed(parts) if part in resources), "app_store_resource")
                if parts[-2:] == ["relationships", "build"]:
                    action = "version_build_relationship"
                raise Failure("APPLE_REQUEST_REJECTED", http_status=error.code, apple_codes=sorted(set(codes)),
                              request_method=method, operation=action,
                              provider_denied_permission=provider_denied_permission) from None
            except (urllib.error.URLError, TimeoutError, OSError):
                if method == "GET" and attempt + 1 < attempts:
                    self.sleep(1 + attempt)
                    continue
                raise Failure("APPLE_READ_UNAVAILABLE" if method == "GET" else "WRITE_OUTCOME_UNCERTAIN") from None
            except Failure as error:
                if method != "GET":
                    raise Failure("WRITE_OUTCOME_UNCERTAIN") from None
                raise error

    def get(self, path):
        return self.request("GET", path)

    def pages(self, path, kind):
        rows, included, seen, pages = [], {}, set(), set()
        for _ in range(MAX_PAGES):
            url = api_url(path)
            require(url not in pages, "APPLE_PAGINATION_INVALID")
            pages.add(url)
            document = self.get(url)
            require(isinstance(document.get("data"), list))
            for row in document["data"]:
                resource(row, kind)
                require(row["id"] not in seen, "APPLE_PAGINATION_INVALID")
                seen.add(row["id"])
                rows.append(row)
            for row in document.get("included", []):
                require(isinstance(row, dict) and isinstance(row.get("type"), str))
                identifier(row.get("id"))
                included[(row["type"], row["id"])] = row
            links = document.get("links", {})
            require(isinstance(links, dict))
            path = links.get("next")
            if path is None:
                return rows, included
            api_url(path)
        raise Failure("APPLE_PAGINATION_LIMIT")


def query(path, **params):
    return path + "?" + urllib.parse.urlencode(params)


def state(version_row):
    attrs = version_row["attributes"]
    result = attrs.get("appVersionState", attrs.get("appStoreState"))
    require(isinstance(result, str) and re.fullmatch(r"[A-Z_]{1,60}", result), "VERSION_STATE_INVALID")
    return result


class Release:
    def __init__(self, api, env):
        self.api, self.env = api, env
        require(env.get("IOS_BUNDLE", BUNDLE) == BUNDLE, "BUNDLE_MISMATCH")

    def snapshot(self):
        app = resource(self.api.get("/v1/apps/" + APP_ID)["data"], "apps")
        require(app["id"] == APP_ID and app["attributes"].get("bundleId") == BUNDLE, "APP_IDENTITY_MISMATCH")
        locale = app["attributes"].get("primaryLocale")
        require(isinstance(locale, str) and re.fullmatch(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*", locale), "PRIMARY_LOCALE_INVALID")
        versions, _ = self.api.pages(query("/v1/apps/" + APP_ID + "/appStoreVersions",
                                           **{"filter[platform]": "IOS", "limit": 200}), "appStoreVersions")
        for row in versions:
            require(row["attributes"].get("platform") == "IOS", "VERSION_PLATFORM_MISMATCH")
            version(row["attributes"].get("versionString"))
            state(row)
        published = [row for row in versions if state(row) in PUBLISHED_STATES]
        require(published, "PUBLISHED_VERSION_UNAVAILABLE")
        store = max(published, key=lambda row: version(row["attributes"]["versionString"]))
        builds, included = self.api.pages(query("/v1/builds", **{
            "filter[app]": APP_ID, "filter[preReleaseVersion.platform]": "IOS",
            "include": "app,preReleaseVersion,appEncryptionDeclaration", "sort": "-uploadedDate", "limit": 200}), "builds")
        require(builds, "EXISTING_BUILDS_UNAVAILABLE")
        for row in builds:
            build_number(row["attributes"].get("version"))
            date(row["attributes"].get("uploadedDate"))
            require(relation(row, "app", "apps") == APP_ID, "BUILD_APP_MISMATCH")
            pre_id = relation(row, "preReleaseVersion", "preReleaseVersions")
            pre = resource(included.get(("preReleaseVersions", pre_id)), "preReleaseVersions")
            require(pre["attributes"].get("platform") == "IOS", "BUILD_PLATFORM_MISMATCH")
            version(pre["attributes"].get("version"))
            row["_marketing"] = canonical_version(pre["attributes"]["version"])
        latest = max(builds, key=lambda row: date(row["attributes"]["uploadedDate"]))
        return {"app": app, "versions": versions, "builds": builds,
                "store_version": canonical_version(store["attributes"]["versionString"]),
                "highest_build": str(max(build_number(row["attributes"]["version"]) for row in builds)),
                "latest_build": latest["attributes"]["version"], "latest_id": latest["id"]}

    def intended(self):
        raw = self.env.get("IOS_VERSION", "")
        intended = canonical_version(raw)
        require(raw == intended, "INTENDED_VERSION_INVALID")
        return intended, str(build_number(self.env.get("IOS_BUILD", "")))

    @staticmethod
    def summary(snapshot):
        return {key: snapshot[key] for key in ("store_version", "highest_build", "latest_build")}

    def preflight(self):
        self.release_notes()
        snapshot = self.snapshot()
        intended, build = self.intended()
        require(version(intended) > version(snapshot["store_version"]), "NEW_VERSION_REQUIRED")
        require(int(build) > int(snapshot["highest_build"]), "NEW_BUILD_REQUIRED")
        require(not any(row["attributes"]["versionString"] != intended and state(row) in EDITABLE_STATES
                        for row in snapshot["versions"]), "OTHER_EDITABLE_VERSION_EXISTS")
        return dict(self.summary(snapshot), result="PREFLIGHT_PASSED", version=intended, build=build)

    def release_notes(self):
        notes = self.env.get("IOS_RELEASE_NOTES", "").replace("\r\n", "\n").strip()
        require(0 < len(notes) <= 4000 and not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", notes),
                "EXPLICIT_RELEASE_NOTES_REQUIRED")
        return notes

    def find_submission(self, version_id):
        # Apple's endpoint documents a state array but no sort order. One
        # scalar state per request avoids relying on undocumented comma
        # serialization and never scans the growing completed history.
        active = {}
        for current_state in sorted(REVIEW_STATES - {"COMPLETE"}):
            current, _ = self.api.pages(query("/v1/apps/" + APP_ID + "/reviewSubmissions",
                **{"filter[state]": current_state, "limit": 200}), "reviewSubmissions")
            for submission in current:
                require(submission["attributes"].get("state") == current_state, "REVIEW_FILTER_NOT_APPLIED")
                active[submission["id"]] = submission
        submissions = list(active.values())
        exact, empty_drafts = [], []
        for submission in submissions:
            attrs = submission["attributes"]
            require(attrs.get("state") in REVIEW_STATES, "REVIEW_STATE_INVALID")
            # Completed historical submissions cannot be modified or reused.
            # An already published exact version/build is reconciled directly.
            if attrs["state"] == "COMPLETE":
                continue
            if attrs.get("platform") not in (None, "IOS"):
                continue
            items, _ = self.api.pages(query("/v1/reviewSubmissions/" + submission["id"] + "/items",
                                      **{"include": "appStoreVersion", "fields[reviewSubmissionItems]": "state,appStoreVersion", "limit": 200}),
                                      "reviewSubmissionItems")
            matches = [item for item in items if item.get("relationships", {}).get("appStoreVersion", {}).get("data") ==
                       {"type": "appStoreVersions", "id": version_id}]
            if matches:
                require(len(matches) == 1 and len(items) == 1, "MIXED_REVIEW_SUBMISSION")
                exact.append(submission)
            elif attrs["state"] == "READY_FOR_REVIEW":
                require(not items, "UNRELATED_REVIEW_DRAFT")
                empty_drafts.append(submission)
            elif attrs["state"] in SUBMITTED_STATES - {"COMPLETE"}:
                raise Failure("OTHER_ACTIVE_REVIEW_EXISTS")
        require(len(exact) <= 1 and len(empty_drafts) <= 1, "REVIEW_SUBMISSION_AMBIGUOUS")
        return (exact[0] if exact else None), (empty_drafts[0] if empty_drafts else None)

    def one(self, method, path, body, kind):
        return resource(self.api.request(method, path, body)["data"], kind)

    def prepare_metadata(self, draft, primary_locale, notes):
        version_id, attrs = draft["id"], draft["attributes"]
        require(isinstance(attrs.get("copyright"), str) and attrs["copyright"].strip(),
                "OWNER_METADATA_REQUIRED", required_fields=["copyright"])
        try:
            detail = resource(self.api.get("/v1/appStoreVersions/" + version_id + "/appStoreReviewDetail")["data"],
                              "appStoreReviewDetails")["attributes"]
        except Failure as error:
            if error.safe.get("http_status") == 404:
                raise Failure("OWNER_REVIEW_METADATA_REQUIRED") from None
            raise
        required = ["contactFirstName", "contactLastName", "contactPhone", "contactEmail"]
        missing = [field for field in required if not isinstance(detail.get(field), str) or not detail[field].strip()]
        require(isinstance(detail.get("demoAccountRequired"), bool), "OWNER_REVIEW_METADATA_REQUIRED",
                required_fields=["demoAccountRequired"])
        if detail["demoAccountRequired"]:
            missing.extend(field for field in ("demoAccountName", "demoAccountPassword")
                           if not isinstance(detail.get(field), str) or not detail[field].strip())
        require(not missing, "OWNER_REVIEW_METADATA_REQUIRED", required_fields=missing)
        localizations, _ = self.api.pages("/v1/appStoreVersions/" + version_id + "/appStoreVersionLocalizations?limit=200",
                                          "appStoreVersionLocalizations")
        primary = [row for row in localizations if row["attributes"].get("locale") == primary_locale]
        require(len(primary) == 1, "OWNER_LOCALIZATION_REQUIRED")
        for row in localizations:
            needed = ["description", "supportUrl"]
            if row != primary[0]:
                needed.append("whatsNew")
            missing = [field for field in needed if not isinstance(row["attributes"].get(field), str) or not row["attributes"][field].strip()]
            require(not missing, "OWNER_LOCALIZATION_REQUIRED", required_fields=missing)
        sets, included = self.api.pages("/v1/appStoreVersionLocalizations/" + primary[0]["id"] +
                                        "/appScreenshotSets?include=appScreenshots&limit=200", "appScreenshotSets")
        ready = False
        for screenshot_set in sets:
            screenshots = screenshot_set.get("relationships", {}).get("appScreenshots", {}).get("data")
            require(isinstance(screenshots, list), "APPLE_RESPONSE_INVALID")
            for linked in screenshots:
                require(isinstance(linked, dict) and linked.get("type") == "appScreenshots")
                shot = resource(included.get(("appScreenshots", identifier(linked.get("id")))), "appScreenshots")
                if shot["attributes"].get("assetDeliveryState", {}).get("state") == "COMPLETE":
                    ready = True
        require(ready, "OWNER_SCREENSHOTS_REQUIRED")
        if primary[0]["attributes"].get("whatsNew") != notes:
            updated = self.one("PATCH", "/v1/appStoreVersionLocalizations/" + primary[0]["id"], {"data": {
                "type": "appStoreVersionLocalizations", "id": primary[0]["id"], "attributes": {"whatsNew": notes}}},
                "appStoreVersionLocalizations")
            require(updated["id"] == primary[0]["id"] and updated["attributes"].get("whatsNew") == notes,
                    "WRITE_OUTCOME_UNCERTAIN")

    def submit(self, wait_seconds=90, sleep=time.sleep):
        intended, target_number = self.intended()
        require(0 <= wait_seconds <= 900, "WAIT_BOUND_INVALID")
        deadline = time.monotonic() + wait_seconds
        while True:
            snapshot = self.snapshot()
            matches = [row for row in snapshot["builds"] if row["attributes"]["version"] == target_number and row["_marketing"] == intended]
            require(len(matches) <= 1, "BUILD_AMBIGUOUS")
            selected = matches[0] if matches else None
            if selected and selected["attributes"].get("processingState") == "VALID":
                break
            if selected:
                require(selected["attributes"].get("processingState") == "PROCESSING", "BUILD_PROCESSING_FAILED")
            require(time.monotonic() < deadline, "BUILD_NOT_READY")
            sleep(min(15, max(0, deadline - time.monotonic())))
        require(snapshot["highest_build"] == target_number and snapshot["latest_id"] == selected["id"], "LATEST_BUILD_REQUIRED")
        attrs = selected["attributes"]
        require(attrs.get("expired") is False and attrs.get("buildAudienceType") == "APP_STORE_ELIGIBLE", "BUILD_NOT_STORE_ELIGIBLE")
        require(isinstance(attrs.get("usesNonExemptEncryption"), bool), "OWNER_EXPORT_COMPLIANCE_REQUIRED")
        if attrs["usesNonExemptEncryption"]:
            require(relation(selected, "appEncryptionDeclaration", "appEncryptionDeclarations", nullable=True) is not None,
                    "OWNER_EXPORT_COMPLIANCE_REQUIRED")
        candidates = [row for row in snapshot["versions"] if canonical_version(row["attributes"]["versionString"]) == intended]
        require(len(candidates) <= 1, "VERSION_AMBIGUOUS")
        draft = candidates[0] if candidates else None
        if draft:
            linked = self.api.get("/v1/appStoreVersions/" + draft["id"] + "/relationships/build")["data"]
            require(linked is None or linked == {"type": "builds", "id": selected["id"]}, "DIFFERENT_BUILD_ALREADY_SELECTED")
            if state(draft) in PUBLISHED_STATES:
                require(linked == {"type": "builds", "id": selected["id"]}, "SUBMITTED_BUILD_MISMATCH")
                return dict(self.summary(snapshot), result="ALREADY_RELEASED", version=intended, build=target_number,
                            version_state=state(draft), release_type=draft["attributes"].get("releaseType"))
            exact, empty = self.find_submission(draft["id"])
            if exact and exact["attributes"]["state"] in SUBMITTED_STATES:
                require(linked == {"type": "builds", "id": selected["id"]}, "SUBMITTED_BUILD_MISMATCH")
                require(draft["attributes"].get("releaseType") == "AFTER_APPROVAL", "EXISTING_RELEASE_POLICY_MISMATCH")
                return dict(self.summary(snapshot), result="ALREADY_SUBMITTED", version=intended, build=target_number,
                            review_state=exact["attributes"]["state"], release_type=draft["attributes"].get("releaseType"))
            require(not exact or exact["attributes"]["state"] == "READY_FOR_REVIEW", "OWNER_REVIEW_RESOLUTION_REQUIRED")
            require(state(draft) in EDITABLE_STATES, "VERSION_NOT_EDITABLE")
            require(version(intended) > version(snapshot["store_version"]), "NEW_VERSION_REQUIRED")
        else:
            require(version(intended) > version(snapshot["store_version"]), "NEW_VERSION_REQUIRED")
            require(not any(state(row) in EDITABLE_STATES for row in snapshot["versions"]), "OTHER_EDITABLE_VERSION_EXISTS")
            exact, empty = None, None
        notes = self.release_notes()
        if not draft:
            draft = self.one("POST", "/v1/appStoreVersions", {"data": {"type": "appStoreVersions", "attributes": {
                "platform": "IOS", "versionString": intended, "releaseType": "AFTER_APPROVAL"},
                "relationships": {"app": {"data": {"type": "apps", "id": APP_ID}}}}}, "appStoreVersions")
            require(draft["attributes"].get("versionString") == intended and draft["attributes"].get("platform") == "IOS",
                    "WRITE_OUTCOME_UNCERTAIN")
            exact, empty = self.find_submission(draft["id"])
        # Do not copy compliance, review identities, logins, privacy data or
        # screenshots from another version. Verify actual owner-prepared data.
        self.prepare_metadata(draft, snapshot["app"]["attributes"]["primaryLocale"], notes)
        if draft["attributes"].get("releaseType") != "AFTER_APPROVAL":
            updated = self.one("PATCH", "/v1/appStoreVersions/" + draft["id"], {"data": {"type": "appStoreVersions",
                "id": draft["id"], "attributes": {"releaseType": "AFTER_APPROVAL"}}}, "appStoreVersions")
            require(updated["id"] == draft["id"] and updated["attributes"].get("releaseType") == "AFTER_APPROVAL",
                    "WRITE_OUTCOME_UNCERTAIN")
        linked = self.api.get("/v1/appStoreVersions/" + draft["id"] + "/relationships/build")["data"]
        require(linked is None or linked == {"type": "builds", "id": selected["id"]}, "DIFFERENT_BUILD_ALREADY_SELECTED")
        if linked is None:
            self.api.request("PATCH", "/v1/appStoreVersions/" + draft["id"] + "/relationships/build",
                             {"data": {"type": "builds", "id": selected["id"]}}, empty=True)
        require(self.api.get("/v1/appStoreVersions/" + draft["id"] + "/relationships/build")["data"] ==
                {"type": "builds", "id": selected["id"]}, "WRITE_OUTCOME_UNCERTAIN")
        exact, empty = self.find_submission(draft["id"])
        if exact and exact["attributes"]["state"] in SUBMITTED_STATES:
            return dict(self.summary(snapshot), result="ALREADY_SUBMITTED", version=intended, build=target_number,
                        review_state=exact["attributes"]["state"], release_type="AFTER_APPROVAL")
        require(not exact or exact["attributes"]["state"] == "READY_FOR_REVIEW", "OWNER_REVIEW_RESOLUTION_REQUIRED")
        submission = exact or empty
        if not submission:
            submission = self.one("POST", "/v1/reviewSubmissions", {"data": {"type": "reviewSubmissions",
                "attributes": {"platform": "IOS"}, "relationships": {"app": {"data": {"type": "apps", "id": APP_ID}}}}},
                "reviewSubmissions")
            require(submission["attributes"].get("state") == "READY_FOR_REVIEW", "WRITE_OUTCOME_UNCERTAIN")
        if not exact:
            self.one("POST", "/v1/reviewSubmissionItems", {"data": {"type": "reviewSubmissionItems", "relationships": {
                "reviewSubmission": {"data": {"type": "reviewSubmissions", "id": submission["id"]}},
                "appStoreVersion": {"data": {"type": "appStoreVersions", "id": draft["id"]}}}}}, "reviewSubmissionItems")
            # Linkage may be omitted in a successful POST response. The
            # following include=appStoreVersion GET verifies the actual item.
        # Re-read contents before the irreversible submission; never submit
        # unrelated items that someone added concurrently.
        exact, _ = self.find_submission(draft["id"])
        require(exact is not None and exact["id"] == submission["id"], "REVIEW_SUBMISSION_CHANGED")
        if exact["attributes"]["state"] in SUBMITTED_STATES:
            submitted = exact
        else:
            require(exact["attributes"]["state"] == "READY_FOR_REVIEW", "OWNER_REVIEW_RESOLUTION_REQUIRED")
            submitted = self.one("PATCH", "/v1/reviewSubmissions/" + exact["id"], {"data": {
                "type": "reviewSubmissions", "id": exact["id"], "attributes": {"submitted": True}}}, "reviewSubmissions")
        require(submitted["id"] == submission["id"] and submitted["attributes"].get("state") in SUBMITTED_STATES,
                "WRITE_OUTCOME_UNCERTAIN")
        return dict(self.summary(snapshot), result="SUBMITTED_FOR_REVIEW", version=intended, build=target_number,
                    review_state=submitted["attributes"]["state"], release_type="AFTER_APPROVAL")


def normalize_approved_draft(release):
    draft_id = "44df1600-abdf-4071-a887-e989378aa256"
    snapshot = release.snapshot()
    current_drafts = [row for row in snapshot["versions"] if state(row) in EDITABLE_STATES]
    require(len(current_drafts) == 1 and snapshot["store_version"] == "1.1.0" and
            snapshot["highest_build"] == "4", "APP_STORE_STATE_CHANGED")
    draft = current_drafts[0]
    require(draft["id"] == draft_id and state(draft) == "PREPARE_FOR_SUBMISSION" and
            draft["attributes"]["versionString"] in ("1.1.2(5)", "1.1.2"), "APP_STORE_DRAFT_CHANGED")
    route = "/v1/appStoreVersions/" + draft_id
    require(release.api.get(route + "/relationships/build")["data"] is None, "APP_STORE_DRAFT_BUILD_ATTACHED")
    if draft["attributes"]["versionString"] != "1.1.2":
        updated = release.one("PATCH", route, {"data": {"type": "appStoreVersions", "id": draft_id,
            "attributes": {"versionString": "1.1.2"}}}, "appStoreVersions")
        require(updated["id"] == draft_id and updated["attributes"]["versionString"] == "1.1.2" and
                state(updated) == "PREPARE_FOR_SUBMISSION", "WRITE_OUTCOME_UNCERTAIN")
    verified = resource(release.api.get(route)["data"], "appStoreVersions")
    require(verified["id"] == draft_id and state(verified) == "PREPARE_FOR_SUBMISSION" and
            verified["attributes"]["versionString"] == "1.1.2" and
            release.api.get(route + "/relationships/build")["data"] is None, "WRITE_OUTCOME_UNCERTAIN")
    return dict(release.summary(snapshot), result="DRAFT_VERSION_CONFIRMED", version="1.1.2", build_attached=False)


def approved_review_environment(env):
    receipt_path = pathlib.Path(env["RUNNER_TEMP"]) / "voxel-approved-ios-receipt" / "voxel-ios-app-store-delivery.json"
    receipt = json.loads(receipt_path.read_text())
    expected = {
        "status": "upload_accepted", "repository": "vp0712/voxelveda-app",
        "run_id": "47000700501", "attempt": "1", "workflow_sha": "f9c0abb7f57df03f57254ab37cef452f66ec865d",
        "source_sha": "2b17030cbc43af37bb0778dea584a3c1697f96a9",
        "ipa_sha256": "ff915cd08b3fef0ce97a39cd04598826208463dc0ea6c53460d9e02950ef08f4",
        "notes_sha256": "c4a7abda5a6a8673448d320b7eae773bc0d66f3bad48bc390d97add306fadae1",
        "bundle_id": "com.voxelveda.app", "version": "1.1.2", "build": "5",
    }
    require(all(receipt.get(key) == value for key, value in expected.items()), "APPROVED_UPLOAD_RECEIPT_REQUIRED")
    return dict(env, IOS_VERSION="1.1.2", IOS_BUILD="5", IOS_BUNDLE="com.voxelveda.app",
                IOS_RELEASE_NOTES="Restored the original Voxel Veda app icon.")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("status", "normalize-approved-draft", "review-approved-build"))
    parser.add_argument("--wait-seconds", type=int, default=90)
    parser.add_argument("--github-output", default=os.environ.get("GITHUB_OUTPUT"))
    args = parser.parse_args(argv)
    try:
        env = approved_review_environment(os.environ) if args.mode == "review-approved-build" else os.environ
        release = Release(API(Auth(env), writable=args.mode != "status"), env)
        if args.mode == "status":
            snapshot = release.snapshot()
            drafts = []
            for row in snapshot["versions"]:
                if state(row) not in EDITABLE_STATES:
                    continue
                link = release.api.get("/v1/appStoreVersions/" + row["id"] + "/relationships/build")["data"]
                linked = next((build for build in snapshot["builds"] if link and build["id"] == link.get("id")), None)
                drafts.append({"id": row["id"], "version": row["attributes"]["versionString"],
                               "state": state(row), "build_attached": link is not None,
                               "build": linked["attributes"]["version"] if linked else None})
            build5 = next((build for build in snapshot["builds"] if build["_marketing"] == "1.1.2" and
                           build["attributes"]["version"] == "5"), None)
            if build5:
                attrs = build5["attributes"]
                approved_build = {"id": build5["id"], "processing": attrs.get("processingState"),
                                  "audience": attrs.get("buildAudienceType"),
                                  "non_exempt_encryption": attrs.get("usesNonExemptEncryption"),
                                  "expired": attrs.get("expired")}
            else:
                approved_build = None
            published_or_draft = [row for row in snapshot["versions"] if row["id"] == "44df1600-abdf-4071-a887-e989378aa256"]
            approved_version = [{"version": row["attributes"]["versionString"], "state": state(row),
                                 "release_type": row["attributes"].get("releaseType")} for row in published_or_draft]
            access = {}
            if approved_version:
                version_path = "/v1/appStoreVersions/44df1600-abdf-4071-a887-e989378aa256"
                reads = {
                    "review_submissions": query("/v1/apps/" + APP_ID + "/reviewSubmissions", **{
                        "filter[state]": "READY_FOR_REVIEW", "limit": 200, "fields[reviewSubmissions]": "state,platform"}),
                    "review_detail": query(version_path + "/appStoreReviewDetail", **{
                        "fields[appStoreReviewDetails]": "demoAccountRequired"}),
                }
                for field, route in reads.items():
                    try:
                        release.api.get(route)
                        access[field] = "readable"
                    except Failure as error:
                        access[field] = {"code": error.code, "status": error.safe.get("http_status")}
            result = dict(release.summary(snapshot), result="STATUS_READ", drafts=drafts,
                          approved_build5=approved_build, approved_version=approved_version, review_access=access)
        elif args.mode == "normalize-approved-draft":
            result = normalize_approved_draft(release)
        else:
            snapshot = release.snapshot()
            require(any(row["id"] == "44df1600-abdf-4071-a887-e989378aa256" and
                        row["attributes"]["versionString"] in ("1.1.2", "1.1.2(5)")
                        for row in snapshot["versions"]), "APP_STORE_DRAFT_CHANGED")
            result = release.submit(wait_seconds=600)
        result.update(mode=args.mode, app_id=APP_ID, bundle_id=BUNDLE)
        if args.github_output:
            with open(args.github_output, "a", encoding="utf-8") as output:
                output.write("store_version=" + canonical_version(result["store_version"]) + "\n")
                output.write("highest_build=" + str(build_number(result["highest_build"])) + "\n")
        print(json.dumps(result, sort_keys=True))
        return 0
    except Failure as error:
        print(json.dumps({"result": "BLOCKED" if error.code != "WRITE_OUTCOME_UNCERTAIN" else "UNCERTAIN",
                          "code": error.code, **error.safe}, sort_keys=True))
        return 3 if error.code == "WRITE_OUTCOME_UNCERTAIN" else 2
    except Exception:
        # No traceback or exception strings can expose API responses, notes,
        # bearer tokens, signing input, key paths or reviewer credentials.
        print(json.dumps({"result": "BLOCKED", "code": "RELEASE_HELPER_ERROR"}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
