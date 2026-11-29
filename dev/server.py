"""Run CleanQueue on your own machine, no AWS needed.

    python3 dev/server.py              # http://localhost:8000
    OFFICER_KEY=secret123456 python3 dev/server.py
    KOODA_FAKE_AI=verified python3 dev/server.py    # pretend photo check, see below

Same API as the Lambda (backend/core.py is shared). Reports are kept in
dev/data/. Phones need HTTPS to share GPS; localhost counts as secure, so test
the citizen page on the same computer, or deploy to AWS (CloudFront gives HTTPS).
The photo check needs AWS, so here it is a stand-in that ignores the photo.
KOODA_FAKE_AI picks its answer: verified, unverified, unclear, unavailable or
reject (a 422, nothing stored). Unset, reports are saved as "unavailable".
This stand-in lives only in this file and is never part of the Lambda.
"""
import json
import os
import re
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "backend"))

import core  # noqa: E402

FRONTEND = os.path.join(ROOT, "frontend")
DATA_DIR = os.path.join(ROOT, "dev", "data")
IMAGE_DIR = os.path.join(DATA_DIR, "images")
REPORTS_FILE = os.path.join(DATA_DIR, "reports.json")
OFFICER_KEY = os.environ.get("OFFICER_KEY", "local-officer-key")
MAX_BODY = 4 * 1024 * 1024
HOTSPOT_ACTION = re.compile(r"/api/hotspots/([^/]{1,100})/(clear|unclear)")


class FileStore:
    def __init__(self):
        self._lock = threading.Lock()
        os.makedirs(IMAGE_DIR, exist_ok=True)

    def _read(self):
        try:
            with open(REPORTS_FILE, "r", encoding="utf-8") as fh:
                return json.load(fh)
        except FileNotFoundError:
            return []

    def _append(self, item, unique_id=False):
        with self._lock:
            items = self._read()
            if unique_id and any(isinstance(i, dict) and i.get("id") == item.get("id") for i in items):
                raise core.Conflict("id already exists")
            items.append(item)
            tmp = REPORTS_FILE + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(items, fh)
            os.replace(tmp, REPORTS_FILE)

    def put_report(self, item):
        self._append(item)

    def put_event(self, item):
        """A clear or void event: refused (Conflict) if the id exists, like the DynamoDB conditional write."""
        self._append(item, unique_id=True)

    def put_image(self, key, data):
        with open(os.path.join(IMAGE_DIR, os.path.basename(key)), "wb") as fh:
            fh.write(data)

    def list_reports(self):
        with self._lock:
            return self._read()

    def image_url(self, key):
        return "/dev-images/" + os.path.basename(key)


STORE = FileStore()
FAKE_AI_LABELS = {   # what Rekognition would say, per KOODA_FAKE_AI mode and category
    "verified": {"dump": [("Garbage", 93.0), ("Trash", 54.0)], "burning": [("Fire", 94.0), ("Smoke", 52.0)]},
    "unverified": {"dump": [("Garbage", 60.0)], "burning": [("Garbage", 77.0), ("Smoke", 52.0)]},
    "unclear": {"dump": [], "burning": []},
}
FAKE_AI_MODES = tuple(FAKE_AI_LABELS) + ("unavailable", "reject")


class FakeChecker:
    """Dev only: an answer chosen by KOODA_FAKE_AI, built with the real core.evaluate_ai_check."""

    def __init__(self, mode):
        self.mode = mode

    def check(self, image, category):
        if self.mode == "reject":
            raise core.ApiError(422, core.AI_PHOTO_REJECTED)
        if self.mode == "unavailable":
            return core.unavailable_ai_check(category)
        labels = [{"Name": n, "Confidence": c} for n, c in FAKE_AI_LABELS[self.mode][category]]
        faces = [{"Confidence": 99.0, "BoundingBox": {"Width": 0.2}}] if self.mode == "verified" else []
        result = core.evaluate_ai_check(category, labels, [], faces)
        if self.mode == "verified":
            result = core.apply_severity(result, 3, "Stand-in answer for local testing.", "dev-stub")
        return result


    def check_after(self, image):
        """The after photo of a clear: verified = clean, unverified = waste still there, unclear = in between."""
        if self.mode == "reject":
            raise core.ApiError(422, core.AI_PHOTO_REJECTED)
        if self.mode == "unavailable":
            return core.unavailable_after_check()
        waste = {"verified": [], "unverified": [("Garbage", 90.0)], "unclear": [("Garbage", 60.0)]}[self.mode]
        return core.evaluate_after_check([{"Name": n, "Confidence": c} for n, c in waste], [], [])


def make_checker():
    mode = os.environ.get("KOODA_FAKE_AI", "").strip()
    if not mode:
        return None
    if mode not in FAKE_AI_MODES:
        sys.exit("KOODA_FAKE_AI must be one of: %s" % ", ".join(FAKE_AI_MODES))
    return FakeChecker(mode)


CHECKER = make_checker()


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=FRONTEND, **kwargs)

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/hotspots":
            if not core.check_officer_key(self.headers.get("x-officer-key"), OFFICER_KEY):
                return self._send_json(401, {"error": "Officer key required"})
            return self._send_json(200, core.get_hotspots(STORE))
        if path.startswith("/dev-images/"):
            name = os.path.basename(path)
            file_path = os.path.join(IMAGE_DIR, name)
            if not name or not os.path.isfile(file_path):
                return self._send_json(404, {"error": "Not found"})
            with open(file_path, "rb") as fh:
                data = fh.read()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path.startswith("/api/"):
            return self._send_json(404, {"error": "Not found"})
        return super().do_GET()

    def _read_json(self, allow_empty=False):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise core.ApiError(400, "Body must be JSON")
        if length > MAX_BODY or (length <= 0 and not allow_empty):
            raise core.ApiError(413, "Request is too large")
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length))
        except ValueError:
            raise core.ApiError(400, "Body must be JSON")

    def do_POST(self):
        path = urlparse(self.path).path
        action = HOTSPOT_ACTION.fullmatch(path)
        if path != "/api/reports" and not action:
            return self._send_json(404, {"error": "Not found"})
        try:
            if action:   # same as the Lambda: the key is checked before anything else
                if not core.check_officer_key(self.headers.get("x-officer-key"), OFFICER_KEY):
                    return self._send_json(401, {"error": "Officer key required"})
                hotspot_id, name = action.groups()
                if name == "clear":
                    return self._send_json(200, core.clear_hotspot(
                        hotspot_id, self._read_json(allow_empty=True), STORE, checker=CHECKER))
                return self._send_json(200, core.unclear_hotspot(hotspot_id, STORE))
            return self._send_json(201, core.create_report(self._read_json(), STORE, checker=CHECKER))
        except core.Conflict:
            return self._send_json(409, {"error": "Someone else just changed this hotspot. Refresh and try again."})
        except core.ApiError as err:
            return self._send_json(err.status, {"error": err.message})

    def end_headers(self):
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("CleanQueue dev server")
    print("  citizen page : http://localhost:%d/" % port)
    print("  officer page : http://localhost:%d/officer.html" % port)
    print("  officer key  : %s" % OFFICER_KEY)
    print("  photo check  : %s" % (os.environ.get("KOODA_FAKE_AI") or "not set (reports saved as unavailable)"))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
