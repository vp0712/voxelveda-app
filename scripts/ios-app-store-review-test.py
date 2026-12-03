#!/usr/bin/env python3
"""Fixture-only review CLI regression tests. Never contacts Apple."""
import base64
import copy
import email.message
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import tempfile
import unittest
import urllib.error
import urllib.parse
from contextlib import redirect_stdout
from unittest import mock

spec = importlib.util.spec_from_file_location("vv_asc_review", pathlib.Path(__file__).with_name("ios-app-store-review.py"))
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)


def row(kind, ident, attrs=None, relationships=None):
    return {"type": kind, "id": ident, "attributes": attrs or {},
            "relationships": relationships or {}}


def link(kind, ident):
    return {"data": {"type": kind, "id": ident}}


class FixtureAPI:
    def __init__(self):
        self.calls, self.submissions, self.items = [], [], []
        self.app = row("apps", review.APP_ID, {"bundleId": review.BUNDLE, "primaryLocale": "en-US"})
        self.store = row("appStoreVersions", "store", {"versionString": "1.1.0(4)", "platform": "IOS",
                         "appVersionState": "READY_FOR_DISTRIBUTION", "releaseType": "AFTER_APPROVAL"})
        self.draft = row("appStoreVersions", "draft", {"versionString": "1.1.1", "platform": "IOS",
                         "appVersionState": "PREPARE_FOR_SUBMISSION", "releaseType": "MANUAL", "copyright": "Verified owner"})
        self.versions = [self.store, self.draft]
        self.builds = [
            row("builds", "build5", {"version": "5", "uploadedDate": "2026-12-02T10:00:00Z", "processingState": "VALID",
                "expired": False, "buildAudienceType": "APP_STORE_ELIGIBLE", "usesNonExemptEncryption": False},
                {"app": link("apps", review.APP_ID), "preReleaseVersion": link("preReleaseVersions", "pre5")}),
            row("builds", "build4", {"version": "4", "uploadedDate": "2026-11-30T10:00:00Z", "processingState": "VALID"},
                {"app": link("apps", review.APP_ID), "preReleaseVersion": link("preReleaseVersions", "pre4")})]
        self.included = {
            ("preReleaseVersions", "pre5"): row("preReleaseVersions", "pre5", {"version": "1.1.1", "platform": "IOS"}),
            ("preReleaseVersions", "pre4"): row("preReleaseVersions", "pre4", {"version": "1.1.0", "platform": "IOS"})}
        self.localization = row("appStoreVersionLocalizations", "locale", {"locale": "en-US", "description": "Existing owner content",
                                  "supportUrl": "https://voxelveda.com", "whatsNew": "Old release text"})
        self.detail = {"contactFirstName": "Private", "contactLastName": "Reviewer", "contactEmail": "private@example.invalid",
                       "contactPhone": "+61000000000", "demoAccountRequired": True,
                       "demoAccountName": "private-demo-name", "demoAccountPassword": "private-demo-secret"}
        self.selected, self.uncertain_item = None, False

    def get(self, path):
        self.calls.append(("GET", path, None))
        if path == "/v1/apps/" + review.APP_ID:
            return {"data": self.app}
        if path.endswith("/appStoreReviewDetail"):
            return {"data": row("appStoreReviewDetails", "detail", self.detail)}
        if path.endswith("/relationships/build"):
            return {"data": self.selected}
        raise AssertionError("Unexpected fixture read")

    def pages(self, path, kind):
        self.calls.append(("GET", path, None))
        if kind == "appStoreVersions":
            return copy.deepcopy(self.versions), {}
        if kind == "builds":
            return copy.deepcopy(self.builds), copy.deepcopy(self.included)
        if kind == "reviewSubmissions":
            state = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query).get("filter[state]", [None])[0]
            return copy.deepcopy([item for item in self.submissions if item["attributes"]["state"] == state]), {}
        if kind == "reviewSubmissionItems":
            return copy.deepcopy(self.items), {}
        if kind == "appStoreVersionLocalizations":
            return [copy.deepcopy(self.localization)], {}
        if kind == "appScreenshotSets":
            return [row(kind, "set", {}, {"appScreenshots": {"data": [{"type": "appScreenshots", "id": "shot"}]}})], {
                ("appScreenshots", "shot"): row("appScreenshots", "shot", {"assetDeliveryState": {"state": "COMPLETE"}})}
        raise AssertionError("Unexpected fixture page read")

    def request(self, method, path, body=None, empty=False):
        self.calls.append((method, path, copy.deepcopy(body)))
        if path.startswith("/v1/appStoreVersionLocalizations/"):
            self.localization["attributes"].update(body["data"]["attributes"])
            return {"data": copy.deepcopy(self.localization)}
        if path == "/v1/appStoreVersions/draft":
            self.draft["attributes"].update(body["data"]["attributes"])
            return {"data": copy.deepcopy(self.draft)}
        if path.endswith("/relationships/build"):
            self.selected = body["data"]
            return None
        if path == "/v1/reviewSubmissions":
            submission = row("reviewSubmissions", "submission", {"state": "READY_FOR_REVIEW", "platform": "IOS"})
            self.submissions.append(submission)
            return {"data": copy.deepcopy(submission)}
        if path == "/v1/reviewSubmissionItems":
            item = row("reviewSubmissionItems", "item", {"state": "READY_FOR_REVIEW"}, body["data"]["relationships"])
            self.items.append(item)
            if self.uncertain_item:
                self.uncertain_item = False
                raise review.Failure("WRITE_OUTCOME_UNCERTAIN")
            return {"data": copy.deepcopy(item)}
        if path == "/v1/reviewSubmissions/submission":
            self.submissions[0]["attributes"]["state"] = "WAITING_FOR_REVIEW"
            return {"data": copy.deepcopy(self.submissions[0])}
        raise AssertionError("Unexpected fixture mutation")


class FakeResponse:
    def __init__(self, status=200, body=b'{"data":[]}', url=review.ORIGIN + "/v1/apps", content_type="application/json"):
        self.status, self.body, self.url = status, body, url
        self.headers = email.message.Message()
        self.headers["Content-Type"] = content_type
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False
    def geturl(self):
        return self.url
    def read(self, limit):
        return self.body[:limit]


class FakeOpener:
    def __init__(self, replies):
        self.replies, self.calls = list(replies), []
    def open(self, req, timeout):
        self.calls.append((req.get_method(), req.full_url, timeout))
        value = self.replies.pop(0)
        if isinstance(value, Exception):
            raise value
        return value


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.api = FixtureAPI()
        self.env = {"IOS_BUNDLE": review.BUNDLE, "IOS_VERSION": "1.1.1", "IOS_BUILD": "5",
                    "IOS_RELEASE_NOTES": "Explicit owner release notes."}
        self.release = review.Release(self.api, self.env)

    def assert_code(self, code, operation):
        with self.assertRaises(review.Failure) as caught:
            operation()
        self.assertEqual(caught.exception.code, code)
        return caught.exception

    def test_status_normalizes_recognized_store_version_without_mutations(self):
        snapshot = self.release.snapshot()
        self.assertEqual(self.release.summary(snapshot), {"store_version": "1.1.0", "highest_build": "5", "latest_build": "5"})
        self.assertTrue(all(method == "GET" for method, _, _ in self.api.calls))
        self.assertEqual(review.version("1"), (1, 0, 0))
        self.assertEqual(review.version("1.0"), (1, 0, 0))
        self.assertEqual(review.version("1.1(4)"), (1, 1, 0))
        for invalid in ["x1.1.0", "1.1.0 anything", "1.1.0(4) extra", "01.1.0", "1.1.0 (4)", "1.1.0.4"]:
            self.assert_code("VERSION_INVALID", lambda value=invalid: review.version(value))

    def test_historical_short_version_and_current_display_suffix_do_not_replace_build_number(self):
        self.api.versions.insert(0, row("appStoreVersions", "oldstore", {"versionString": "1.0", "platform": "IOS",
                                     "appVersionState": "READY_FOR_DISTRIBUTION"}))
        self.api.builds[0]["attributes"]["version"] = "4"
        self.api.builds[1]["attributes"]["version"] = "3"
        snapshot = self.release.snapshot()
        self.assertEqual(snapshot["store_version"], "1.1.0")
        self.assertEqual(snapshot["highest_build"], "4")
        self.env["IOS_BUILD"] = "5"
        self.assertEqual(self.release.preflight()["result"], "PREFLIGHT_PASSED")
        self.env["IOS_VERSION"] = "1.2"
        self.assert_code("INTENDED_VERSION_INVALID", self.release.preflight)

    def test_preflight_requires_strictly_higher_version_and_build(self):
        self.assert_code("NEW_BUILD_REQUIRED", self.release.preflight)
        self.env["IOS_BUILD"] = "6"
        self.assertEqual(self.release.preflight()["result"], "PREFLIGHT_PASSED")
        self.env["IOS_VERSION"] = "1.1.0"
        self.assert_code("NEW_VERSION_REQUIRED", self.release.preflight)
        self.assertTrue(all(method == "GET" for method, _, _ in self.api.calls))

    def test_preflight_blocks_missing_notes_before_any_upload_or_api_work(self):
        for notes in ["", "  ", "unsafe\x00text", "x" * 4001]:
            self.env["IOS_RELEASE_NOTES"] = notes
            self.assert_code("EXPLICIT_RELEASE_NOTES_REQUIRED", self.release.preflight)
        self.assertEqual(self.api.calls, [])

    def test_identity_platform_highest_and_eligibility_fail_closed(self):
        self.api.app["attributes"]["bundleId"] = "other.example"
        self.assert_code("APP_IDENTITY_MISMATCH", self.release.snapshot)
        self.api.app["attributes"]["bundleId"] = review.BUNDLE
        self.api.included[("preReleaseVersions", "pre5")]["attributes"]["platform"] = "MAC_OS"
        self.assert_code("BUILD_PLATFORM_MISMATCH", self.release.snapshot)
        self.api.included[("preReleaseVersions", "pre5")]["attributes"]["platform"] = "IOS"
        self.api.builds[0]["attributes"]["buildAudienceType"] = "INTERNAL_ONLY"
        self.assert_code("BUILD_NOT_STORE_ELIGIBLE", lambda: self.release.submit(0))
        self.assertTrue(all(method == "GET" for method, _, _ in self.api.calls))

    def test_missing_review_identity_and_export_data_not_invented(self):
        self.api.detail.pop("demoAccountPassword")
        error = self.assert_code("OWNER_REVIEW_METADATA_REQUIRED", lambda: self.release.submit(0))
        self.assertEqual(error.safe["required_fields"], ["demoAccountPassword"])
        self.assertTrue(all(method == "GET" for method, _, _ in self.api.calls))
        self.api.builds[0]["attributes"]["usesNonExemptEncryption"] = None
        self.assert_code("OWNER_EXPORT_COMPLIANCE_REQUIRED", lambda: self.release.submit(0))

    def test_modern_submission_payload_and_safe_idempotent_second_run(self):
        result = self.release.submit(0)
        self.assertEqual(result["result"], "SUBMITTED_FOR_REVIEW")
        self.assertEqual(result["review_state"], "WAITING_FOR_REVIEW")
        self.assertEqual(result["release_type"], "AFTER_APPROVAL")
        writes = [call for call in self.api.calls if call[0] != "GET"]
        final = writes[-1]
        self.assertEqual(final, ("PATCH", "/v1/reviewSubmissions/submission", {"data": {
            "type": "reviewSubmissions", "id": "submission", "attributes": {"submitted": True}}}))
        self.assertTrue(any(path == "/v1/reviewSubmissionItems" and body["data"]["relationships"]["appStoreVersion"] ==
                            link("appStoreVersions", "draft") for _, path, body in writes))
        count = len(writes)
        self.assertEqual(self.release.submit(0)["result"], "ALREADY_SUBMITTED")
        self.assertEqual(len([call for call in self.api.calls if call[0] != "GET"]), count)
        serialized = json.dumps(result)
        for secret in ["private-demo-secret", "private@example.invalid", "Explicit owner release notes"]:
            self.assertNotIn(secret, serialized)

    def test_uncertain_item_creation_reconciles_on_next_invocation_without_duplicate(self):
        self.api.uncertain_item = True
        self.assert_code("WRITE_OUTCOME_UNCERTAIN", lambda: self.release.submit(0))
        self.assertEqual(len(self.api.items), 1)
        self.assertEqual(self.release.submit(0)["result"], "SUBMITTED_FOR_REVIEW")
        self.assertEqual(len([call for call in self.api.calls if call[1] == "/v1/reviewSubmissionItems"]), 1)

    def test_unrelated_or_mixed_draft_cannot_be_submitted(self):
        self.api.submissions = [row("reviewSubmissions", "submission", {"state": "READY_FOR_REVIEW", "platform": "IOS"})]
        self.api.items = [row("reviewSubmissionItems", "other", {}, {"appStoreVersion": link("appStoreVersions", "different")})]
        self.assert_code("UNRELATED_REVIEW_DRAFT", lambda: self.release.submit(0))
        self.api.items.append(row("reviewSubmissionItems", "ours", {}, {"appStoreVersion": link("appStoreVersions", "draft")}))
        self.assert_code("MIXED_REVIEW_SUBMISSION", lambda: self.release.submit(0))
        self.assertTrue(all(method == "GET" for method, _, _ in self.api.calls))

    def test_prior_manual_submission_not_misreported_as_automatic(self):
        self.release.submit(0)
        self.api.draft["attributes"]["releaseType"] = "MANUAL"
        self.assert_code("EXISTING_RELEASE_POLICY_MISMATCH", lambda: self.release.submit(0))

    def test_failed_or_missing_processing_is_not_success(self):
        for processing in ["FAILED", "INVALID", None]:
            self.api.builds[0]["attributes"]["processingState"] = processing
            self.assert_code("BUILD_PROCESSING_FAILED", lambda: self.release.submit(0))
        self.api.builds[0]["attributes"]["processingState"] = "PROCESSING"
        self.assert_code("BUILD_NOT_READY", lambda: self.release.submit(0))

    def test_bounded_processing_wait_uses_fresh_reads_and_eventual_valid_state(self):
        self.api.builds[0]["attributes"]["processingState"] = "PROCESSING"
        waits = []
        def advance(seconds):
            waits.append(seconds)
            self.api.builds[0]["attributes"]["processingState"] = "VALID"
        self.assertEqual(self.release.submit(900, sleep=advance)["result"], "SUBMITTED_FOR_REVIEW")
        self.assertEqual(waits, [15])
        self.assert_code("WAIT_BOUND_INVALID", lambda: self.release.submit(901, sleep=advance))

    def test_many_completed_submissions_skip_item_reads(self):
        self.api.submissions = [row("reviewSubmissions", "old-" + str(index), {"state": "COMPLETE", "platform": "IOS"})
                                for index in range(25)]
        self.assertEqual(self.release.find_submission("draft"), (None, None))
        self.assertFalse(any("/items?" in path for _, path, _ in self.api.calls))

    def test_published_exact_build_reconciles_without_historical_item_reads_or_writes(self):
        self.api.draft["attributes"]["appVersionState"] = "READY_FOR_DISTRIBUTION"
        self.api.selected = {"type": "builds", "id": "build5"}
        self.assertEqual(self.release.submit(0)["result"], "ALREADY_RELEASED")
        self.assertTrue(all(method == "GET" for method, _, _ in self.api.calls))
        self.assertFalse(any("/reviewSubmissions" in path for _, path, _ in self.api.calls))


class TransportTests(unittest.TestCase):
    def api(self, replies, writable=False):
        opener = FakeOpener(replies)
        auth = mock.Mock()
        auth.token.return_value = "synthetic-bearer-not-a-secret"
        return review.API(auth, writable=writable, opener=opener, sleep=lambda _: None), opener

    def test_read_retries_are_bounded_and_mutation_never_retries(self):
        transient = urllib.error.URLError("private-provider-string")
        api, opener = self.api([transient, transient, FakeResponse()])
        self.assertEqual(api.get("/v1/apps"), {"data": []})
        self.assertEqual(len(opener.calls), 3)
        api, opener = self.api([transient, FakeResponse()], writable=True)
        with self.assertRaises(review.Failure) as caught:
            api.request("POST", "/v1/reviewSubmissions", {"data": {}})
        self.assertEqual(caught.exception.code, "WRITE_OUTCOME_UNCERTAIN")
        self.assertEqual(len(opener.calls), 1)

    def test_mutating_http_408_is_uncertain_without_retry(self):
        error = urllib.error.HTTPError(review.ORIGIN + "/v1/reviewSubmissions", 408, "private-response", {}, io.BytesIO(b"private"))
        api, opener = self.api([error, FakeResponse()], writable=True)
        with self.assertRaises(review.Failure) as caught:
            api.request("POST", "/v1/reviewSubmissions", {"data": {}})
        self.assertEqual(caught.exception.code, "WRITE_OUTCOME_UNCERTAIN")
        self.assertEqual(caught.exception.safe, {"http_status": 408})
        self.assertEqual(len(opener.calls), 1)

    def test_redirect_origin_pagination_and_read_only_guards(self):
        for path in ["https://evil.invalid/v1/apps", "//evil.invalid/v1/apps", "http://api.appstoreconnect.apple.com/v1/apps",
                     "https://api.appstoreconnect.apple.com:443/v1/apps", "/v1/%2e%2e/private"]:
            with self.assertRaises(review.Failure):
                review.api_url(path)
        api, opener = self.api([])
        with self.assertRaises(review.Failure) as caught:
            api.request("PATCH", "/v1/reviewSubmissions/x", {"data": {}})
        self.assertEqual(caught.exception.code, "READ_ONLY_MODE")
        self.assertEqual(opener.calls, [])
        data = json.dumps({"data": [], "links": {"next": "https://evil.invalid/v1/apps"}}).encode()
        api, opener = self.api([FakeResponse(body=data)])
        with self.assertRaises(review.Failure):
            api.pages("/v1/apps", "apps")
        self.assertEqual(len(opener.calls), 1)
        self.assertIsNone(review.NoRedirect().redirect_request(None, None, 302, "", {}, "https://evil.invalid"))

    def test_malformed_success_or_wrong_status_is_not_claimed_success(self):
        for response in [FakeResponse(body=b'{"wrong":[]}'), FakeResponse(body=b"not json"),
                         FakeResponse(body=b'{"data":NaN}'), FakeResponse(content_type="text/html"),
                         FakeResponse(status=202)]:
            api, _ = self.api([response])
            with self.assertRaises(review.Failure):
                api.get("/v1/apps")
        api, _ = self.api([FakeResponse(status=201, body=b"not json", url=review.ORIGIN + "/v1/reviewSubmissions")], writable=True)
        with self.assertRaises(review.Failure) as caught:
            api.request("POST", "/v1/reviewSubmissions", {"data": {}})
        self.assertEqual(caught.exception.code, "WRITE_OUTCOME_UNCERTAIN")

    def test_only_safe_error_codes_are_exposed(self):
        body = json.dumps({"errors": [{"code": "ENTITY_ERROR.ATTRIBUTE.REQUIRED", "detail": "private-demo-secret",
                                      "title": "private@example.invalid"}]}).encode()
        error = urllib.error.HTTPError(review.ORIGIN + "/v1/apps", 422, "private-response", {}, io.BytesIO(body))
        api, _ = self.api([error])
        with self.assertRaises(review.Failure) as caught:
            api.get("/v1/apps")
        self.assertEqual(caught.exception.safe, {"http_status": 422, "apple_codes": ["ENTITY_ERROR.ATTRIBUTE.REQUIRED"],
                                                 "request_method": "GET", "operation": "apps",
                                                 "provider_denied_permission": False})
        self.assertNotIn("private", str(caught.exception.safe))

    def test_real_synthetic_es256_signature_and_permissions(self):
        with tempfile.TemporaryDirectory() as directory:
            private = pathlib.Path(directory) / "synthetic-key.p8"
            result = subprocess.run(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt",
                                     "ec_paramgen_curve:P-256", "-out", str(private)], capture_output=True)
            self.assertEqual(result.returncode, 0)
            private.chmod(0o600)
            auth = review.Auth({"IOS_ASC_API_KEY_ID": "FIXTURE123", "IOS_ASC_API_ISSUER_ID":
                                "12345678-1234-1234-1234-123456789abc", "IOS_ASC_PRIVATE_KEY_FILE": str(private)})
            token = auth.token()
            parts = token.split(".")
            self.assertEqual(len(parts), 3)
            raw = base64.urlsafe_b64decode(parts[2] + "==")
            self.assertEqual(len(raw), 64)
            def integer(value):
                value = value.lstrip(b"\0") or b"\0"
                if value[0] & 0x80:
                    value = b"\0" + value
                return b"\x02" + bytes([len(value)]) + value
            content = integer(raw[:32]) + integer(raw[32:])
            signature = pathlib.Path(directory) / "signature.der"
            signature.write_bytes(b"\x30" + bytes([len(content)]) + content)
            public = pathlib.Path(directory) / "public.pem"
            public.write_bytes(auth.openssl(["pkey", "-in", str(private), "-pubout"]))
            check = subprocess.run(["openssl", "dgst", "-sha256", "-verify", str(public), "-signature", str(signature)],
                                   input=(parts[0] + "." + parts[1]).encode(), capture_output=True)
            self.assertEqual(check.returncode, 0)
            claims = json.loads(base64.urlsafe_b64decode(parts[1] + "=="))
            self.assertEqual(claims["aud"], "appstoreconnect-v1")
            self.assertLessEqual(claims["exp"] - claims["iat"], 305)
            private.chmod(0o644)
            with self.assertRaises(review.Failure) as caught:
                review.Auth({"IOS_ASC_API_KEY_ID": "FIXTURE123", "IOS_ASC_API_ISSUER_ID":
                            "12345678-1234-1234-1234-123456789abc", "IOS_ASC_PRIVATE_KEY_FILE": str(private)})
            self.assertEqual(caught.exception.code, "ASC_KEY_FILE_UNSAFE")


if __name__ == "__main__":
    unittest.main(verbosity=2)
