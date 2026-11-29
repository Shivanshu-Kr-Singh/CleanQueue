"""CleanQueue core logic.

No AWS imports here, so it runs (and is tested) anywhere. The storage layer is
passed in as `store`, which must provide:

    put_report(item: dict)          save one report
    put_image(key: str, data: bytes) save one photo
    put_event(item: dict)            save one clear or void event; must use a
                                     conditional write (id must not exist yet)
                                     and raise Conflict when the id is taken
    list_reports() -> list[dict]     every saved item of every type (the name is
                                     kept for compatibility); an item without a
                                     "type" attribute is a report
    image_url(key: str) -> str       a URL the officer's browser can load
"""
import base64
import binascii
import hmac
import math
import re
import uuid
from datetime import datetime, timedelta, timezone

RADIUS_M = 50.0                    # reports closer than this form one hotspot
MAX_IMAGE_BYTES = 2 * 1024 * 1024  # decoded photo size limit
MAX_PHOTOS_PER_HOTSPOT = 3
EARTH_RADIUS_M = 6371000.0

# ------------------------------------------------- priority score (tune here)
# The score is a plain sum of six factors, so every rank can be explained.
# SCORE_WEIGHTS holds the most points each factor can add. Keep them adding up
# to 100: then the score runs from 0 to 100 and the breakdown adds up exactly.
SCORE_WEIGHTS = {
    "age": 35,         # how long the spot has been open
    "reporters": 22,   # independent reporters (one phone counts once)
    "active": 8,       # a report came in recently
    "burning": 15,     # waste is being burned: smoke and health risk
    "evidence": 10,    # at least one report has a photo
    "recurrence": 10,  # the spot came back after officers cleared it
}
if sum(SCORE_WEIGHTS.values()) != 100:   # checked when this file loads, so a bad tune fails at once, not quietly
    raise ValueError("SCORE_WEIGHTS must add up to 100, not %s" % sum(SCORE_WEIGHTS.values()))
RECURRENCE_FULL_CLEARS = 2   # cleared this many times (or more) earns all the recurrence points
CLEARED_WINDOW_DAYS = 30     # the officer list keeps a cleared hotspot this long
CLEAR_NOTE_MAX = 200         # longest officer note on a clear, in characters
AGE_FULL_DAYS = 30           # open this many days or more earns all the age points
REPORTERS_FULL_EXTRA = 3     # this many reporters beyond the first earns all the reporter points
ACTIVE_WINDOW_HOURS = 48     # "recent" = the latest report is at most this old
# Only the minimum points are meant to be tuned. Keep the four names: the officer
# page picks each band's colour by its name (Urgent, High, Medium, Low).
PRIORITY_BANDS = (           # (name, minimum points), highest first
    ("Urgent", 70),
    ("High", 50),
    ("Medium", 30),
    ("Low", 0),
)

CATEGORIES = ("dump", "burning")
DEFAULT_CATEGORY = "dump"    # reports without a category (older ones) count as a dump
DEVICE_ID_PATTERN = re.compile(r"[A-Za-z0-9-]{8,64}")   # the anonymous browser id

# ------------------------------------------------ AI photo check (tune here)
# Amazon Rekognition looks at each photo. Every confidence in an "aiCheck" is on
# Rekognition's own 0 to 100 scale (not 0 to 1), rounded to 1 decimal place.
# The check only ever LOWERS points: see AI_EVIDENCE_FACTOR and AI_BURNING_FACTOR.
# The thresholds below are first guesses from 18 openly licensed photos, not a
# measured accuracy. Re-tune them on real reports.
AI_STATUSES = ("verified", "unverified", "unclear", "unavailable")
# The "after" photo an officer attaches to a clear is judged the other way round:
# it should show NO waste. It never blocks a clear (only a hard moderation hit does).
AFTER_STATUSES = ("clear", "still_waste", "unclear", "unavailable")
AFTER_CLEAR_BELOW = 50       # no waste label at or above this: the spot looks clean
AFTER_STILL_WASTE_MIN = 75   # a waste label at or above this: waste is still there
HOTSPOT_ID_PATTERN = re.compile(r"[0-9a-f]{32}")   # report ids are uuid4 hex
AI_WASTE_LABELS = frozenset(("Garbage", "Trash", "Landfill", "Litter", "Rubbish", "Waste", "Junkyard", "Rubble"))
AI_FIRE_LABELS = frozenset(("Fire", "Flame", "Bonfire"))
AI_SMOKE_LABELS = frozenset(("Smoke", "Smog"))   # supporting evidence only, never enough alone
# Deliberately NOT listed: Plastic, Plastic Bag, Trash Can, Fireworks, Forest Fire, Weapon, Pollution.
DUMP_VERIFIED_MIN = 75       # category dump: waste label at or above this is "verified"
UNVERIFIED_MIN = 50          # a waste (or fire) label at or above this is "unverified"
BURNING_VERIFIED_MIN = 80    # category burning: a fire label at or above this is "verified"
SMOKE_MIN = 50               # smoke counts with a waste label at or above UNVERIFIED_MIN
# A photo is refused (HTTP 422, nothing stored) only for these Rekognition
# moderation categories. They are top-level (taxonomy level 1) names of the
# content moderation taxonomy v7. Any other moderation label only sets a flag.
HARD_MODERATION_CATEGORIES = ("Explicit", "Violence")
HARD_MODERATION_MIN = 80     # confidence at or above this refuses the photo; 79 only flags it
FACE_MIN_CONFIDENCE = 90     # a face counts only if Rekognition is this sure ...
FACE_MIN_WIDTH = 0.03        # ... and its box is at least this share of the image width (pictures on walls are tiny)
AI_REASON_MAX = 160
AI_MAX_ITEMS = 200           # most labels or faces read from one response
AI_MAX_TOP_LABELS = 5
AI_PHOTO_REJECTED = "This photo cannot be accepted. Please photograph the waste only."
# Share of the evidence points (photo attached) and burning points kept per
# status. All between 0 and 1, so the AI can only lower a score, never raise it.
AI_EVIDENCE_FACTOR = {"verified": 1.0, "unavailable": 1.0, "unverified": 0.7, "unclear": 0.3}
AI_BURNING_FACTOR = {"verified": 1.0, "unavailable": 1.0, "unverified": 0.65, "unclear": 0.25}
for _factors in (AI_EVIDENCE_FACTOR, AI_BURNING_FACTOR):   # checked when this file loads, like SCORE_WEIGHTS
    if set(_factors) != set(AI_STATUSES) or not all(0 <= v <= 1 for v in _factors.values()):
        raise ValueError("AI factors need one value from 0 to 1 for each of %s" % (AI_STATUSES,))


class Conflict(Exception):
    """put_event found that the item id already exists (a simultaneous clear or undo)."""


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------- time helpers

def utcnow():
    return datetime.now(timezone.utc)


def to_iso(dt):
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_iso(value):
    """Parse an ISO-8601 string to an aware UTC datetime, or None if invalid."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


# ------------------------------------------------------------------ validation
LOCATION_SOURCES = ("gps", "pin", "manual")
MAX_PIN_OFFSET_M = 500
HAND_PLACED_OFFSET_M = 50
NCR_BOX = (28.0, 29.0, 76.6, 77.8)   # lat min, lat max, lng min, lng max

def _number(value, name, low, high):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ApiError(400, "%s must be a number" % name)
    if math.isnan(value) or math.isinf(value) or value < low or value > high:
        raise ApiError(400, "%s is out of range" % name)
    return float(value)


def _decode_image(value):
    if not isinstance(value, str) or not value:
        raise ApiError(400, "A photo is required")
    if value.startswith("data:"):
        value = value.partition(",")[2]
    if len(value) > MAX_IMAGE_BYTES * 4 // 3 + 16:  # cheap check before decoding
        raise ApiError(413, "Photo is too large")
    try:
        data = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise ApiError(400, "Photo is not valid base64")
    if len(data) > MAX_IMAGE_BYTES:
        raise ApiError(413, "Photo is too large")
    if data[:3] != b"\xff\xd8\xff":
        raise ApiError(400, "Photo must be a JPEG")
    return data


def normalize_category(value):
    """No category (older pages) means a dump. Anything but "dump" or "burning" is a 400."""
    if value is None:
        return DEFAULT_CATEGORY
    if isinstance(value, str) and value in CATEGORIES:
        return value
    raise ApiError(400, 'category must be "dump" or "burning"')


def clean_device_id(value):
    """The anonymous browser id if it looks right (8 to 64 letters, digits or
    hyphens), otherwise None. A bad id is ignored, never an error. fullmatch,
    because a "$" pattern would let a trailing newline through."""
    if isinstance(value, str) and DEVICE_ID_PATTERN.fullmatch(value):
        return value
    return None


def check_officer_key(provided, expected):
    if not provided or not expected:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


# ------------------------------------------------------------- AI photo check
def _confidence(value):
    """A confidence on the 0 to 100 scale, rounded to 1 decimal. Anything that is
    not a real number in that range (missing, text, NaN, negative, over 100) is 0."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    if math.isnan(value) or value < 0 or value > 100:
        return 0.0
    return round(float(value), 1)


def _items(value):
    """The first AI_MAX_ITEMS dict entries of a list, or None if value is not a list."""
    if not isinstance(value, (list, tuple)):
        return None
    return [v for v in value[:AI_MAX_ITEMS] if isinstance(v, dict)]


def is_hard_moderation(moderation_labels):
    """True if a top-level Explicit or Violence label reaches HARD_MODERATION_MIN.
    A top-level label has ParentName "" (or TaxonomyLevel 1). Child labels such as
    "Weapons" are returned together with their parent, so the parent decides."""
    for label in _items(moderation_labels) or []:
        parent = label.get("ParentName")
        top = (parent in ("", None)) and label.get("TaxonomyLevel", 1) == 1
        if (top and label.get("Name") in HARD_MODERATION_CATEGORIES
                and _confidence(label.get("Confidence")) >= HARD_MODERATION_MIN):
            return True
    return False


def _in_families(name):
    return isinstance(name, str) and (name in AI_WASTE_LABELS or name in AI_FIRE_LABELS or name in AI_SMOKE_LABELS)


def _family_confidences(labels):
    """Highest confidence per label name, for the waste, fire and smoke families only."""
    best = {}
    for label in labels:
        name = label.get("Name")
        if _in_families(name):
            best[name] = max(best.get(name, 0.0), _confidence(label.get("Confidence")))
    return best


def _family_max(best, family):
    return max([c for n, c in best.items() if n in family] or [0.0])


def _count_faces(faces, image_width):
    count = 0
    for face in faces:
        if _confidence(face.get("Confidence")) < FACE_MIN_CONFIDENCE:
            continue
        box = face.get("BoundingBox")
        width = box.get("Width") if isinstance(box, dict) else None
        if isinstance(width, bool) or not isinstance(width, (int, float)) or math.isnan(width) or width <= 0:
            continue
        if width > 1:      # a box in pixels: needs the image width to become a share
            if not isinstance(image_width, (int, float)) or isinstance(image_width, bool) or image_width <= 0:
                continue
            width = width / image_width
        if width >= FACE_MIN_WIDTH:
            count += 1
    return count


def ai_status(category, waste, fire, smoke):
    """verified, unverified or unclear for the category the citizen chose."""
    if category == "burning":
        if fire >= BURNING_VERIFIED_MIN:
            return "verified"
        if fire >= UNVERIFIED_MIN or waste >= UNVERIFIED_MIN or (smoke >= SMOKE_MIN and waste >= UNVERIFIED_MIN):
            return "unverified"      # waste is real, burning is unproven
        return "unclear"
    if waste >= DUMP_VERIFIED_MIN:
        return "verified"
    return "unverified" if waste >= UNVERIFIED_MIN else "unclear"


def _ai_dict(status, category, waste, fire, smoke, top, faces, flag, now, model):
    return {
        "status": status,
        "category": category,
        "wasteConfidence": waste,
        "fireConfidence": fire,
        "smokeConfidence": smoke,
        "topLabels": top,
        "facesVisible": faces,
        "moderationFlag": flag,
        "severity": None,
        "reason": None,
        "model": model,
        "checkedAt": to_iso(now or utcnow()),
    }


def unavailable_ai_check(category=DEFAULT_CATEGORY, now=None):
    """The check did not run or could not finish: no penalty, nothing claimed."""
    return _ai_dict("unavailable", category if category in CATEGORIES else DEFAULT_CATEGORY,
                    0.0, 0.0, 0.0, [], 0, False, now, None)


def evaluate_ai_check(category, labels, moderation_labels, faces, image_width=None, now=None):
    """Turn Rekognition-shaped data into the stored "aiCheck" dict.
    labels, moderation_labels and faces are the lists Rekognition returns
    ("Labels", "ModerationLabels", "FaceDetails"); None means that call failed.
    Raises ApiError(422) for a hard moderation hit. If the labels or the
    moderation call failed the answer is "unavailable": we cannot vouch for the
    photo. If only the face call failed, faces count as 0 and the rest is kept.
    Never stores face boxes or raw responses."""
    category = category if category in CATEGORIES else DEFAULT_CATEGORY
    if is_hard_moderation(moderation_labels):
        raise ApiError(422, AI_PHOTO_REJECTED)
    label_items, moderation_items = _items(labels), _items(moderation_labels)
    if label_items is None or moderation_items is None:
        return unavailable_ai_check(category, now)
    best = _family_confidences(label_items)
    waste, fire = _family_max(best, AI_WASTE_LABELS), _family_max(best, AI_FIRE_LABELS)
    smoke = _family_max(best, AI_SMOKE_LABELS)
    top = [{"name": n, "confidence": c}
           for n, c in sorted(best.items(), key=lambda kv: (-kv[1], kv[0])) if c > 0][:AI_MAX_TOP_LABELS]
    face_items = _items(faces)
    face_count = _count_faces(face_items, image_width) if face_items is not None else 0
    flagged = any(_confidence(m.get("Confidence")) > 0 for m in moderation_items)
    return _ai_dict(ai_status(category, waste, fire, smoke), category, waste, fire, smoke,
                    top, face_count, flagged, now, "rekognition")


def _clean_text(value, limit):
    """Plain one-line text: no control characters or angle brackets, capped. Model output is untrusted."""
    if not isinstance(value, str):
        return None
    text = re.sub(r"[\x00-\x1f\x7f<>]+", " ", value)
    text = re.sub(r"\s+", " ", text).strip()[:limit].strip()
    return text or None


def clean_severity(value):
    """An int from 1 to 5, or None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return None
    return int(value) if 1 <= value <= 5 else None


def apply_severity(ai_check, severity, reason, model):
    """The check with an optional AI severity, reason and model name added. Display only:
    nothing here touches the score. Invalid values leave the check unchanged."""
    severity = clean_severity(severity)
    model = _clean_text(model, 80)
    if severity is None or model is None or ai_check.get("status") == "unavailable":
        return ai_check
    out = dict(ai_check)
    out.update({"severity": severity, "reason": _clean_text(reason, AI_REASON_MAX), "model": model})
    return out


def sanitize_ai_check(value):
    """A stored (or checker-supplied) aiCheck in the exact stored shape, or None if it
    is missing or has no valid status. Every field is validated again, so odd data
    in the table can neither break the page nor change a score unexpectedly."""
    if not isinstance(value, dict) or value.get("status") not in AI_STATUSES:
        return None
    labels = []
    for entry in (value.get("topLabels") if isinstance(value.get("topLabels"), list) else [])[:AI_MAX_TOP_LABELS]:
        name = entry.get("name") if isinstance(entry, dict) else None
        if _in_families(name):
            labels.append({"name": name, "confidence": _confidence(entry.get("confidence"))})
    faces = value.get("facesVisible")
    faces = int(faces) if isinstance(faces, (int, float)) and not isinstance(faces, bool) \
        and not math.isnan(faces) and 0 <= faces <= 99 else 0
    checked = parse_iso(value.get("checkedAt"))
    model = _clean_text(value.get("model"), 80)
    return {
        "status": value["status"],
        "category": value.get("category") if value.get("category") in CATEGORIES else DEFAULT_CATEGORY,
        "wasteConfidence": _confidence(value.get("wasteConfidence")),
        "fireConfidence": _confidence(value.get("fireConfidence")),
        "smokeConfidence": _confidence(value.get("smokeConfidence")),
        "topLabels": labels,
        "facesVisible": faces,
        "moderationFlag": value.get("moderationFlag") is True,
        "severity": clean_severity(value.get("severity")),
        "reason": _clean_text(value.get("reason"), AI_REASON_MAX),
        "model": model,
        "checkedAt": to_iso(checked) if checked else None,
    }


def public_ai_check(ai_check):
    """What the citizen page gets back: the status and a few safe numbers, no labels."""
    keys = ("status", "wasteConfidence", "fireConfidence", "facesVisible", "severity", "reason", "model")
    return {k: ai_check[k] for k in keys}


def _run_check(checker, image, category, now):
    """The check result for one photo. A hard moderation hit (ApiError) is passed on;
    any other problem, or no checker at all, means "unavailable" and the report is kept."""
    if checker is None:
        return unavailable_ai_check(category, now)
    try:
        result = sanitize_ai_check(checker.check(image, category))
    except ApiError:
        raise
    except Exception:
        result = None
    return result or unavailable_ai_check(category, now)


# --------------------------------------------------------------------- reports

def _validate_location(body, lat, lng):
    """Optional pin fields. No "locationSource" = legacy payload: nothing checked,
    nothing added. Otherwise returns {"locationSource"} plus "pinOffsetMeters"
    (pin to phone fix, 0.1 m) when gpsLat/gpsLng are sent. More than
    MAX_PIN_OFFSET_M away is refused; "manual" must lie in the Delhi NCR box."""
    if "locationSource" not in body:
        return {}
    source = body.get("locationSource")
    if not isinstance(source, str) or source not in LOCATION_SOURCES:
        raise ApiError(400, "locationSource must be gps, pin or manual")
    out = {"locationSource": source}
    if source == "manual" and not (NCR_BOX[0] <= lat <= NCR_BOX[1] and NCR_BOX[2] <= lng <= NCR_BOX[3]):
        raise ApiError(400, "That spot is outside Delhi NCR. Place the pin inside the city.")
    gps_lat, gps_lng = body.get("gpsLat"), body.get("gpsLng")
    if gps_lat is not None or gps_lng is not None:
        gps_lat = _number(gps_lat, "gpsLat", -90, 90)
        gps_lng = _number(gps_lng, "gpsLng", -180, 180)
        offset = round(haversine_m(lat, lng, gps_lat, gps_lng), 1)
        if offset > MAX_PIN_OFFSET_M:
            raise ApiError(400, "The pin is too far from where your phone located you. "
                                "Move it closer or reset to your GPS.")
        out["pinOffsetMeters"] = offset
    return out
def create_report(body, store, now=None, checker=None):
    """Validate, check the photo, then save one citizen report. Returns
    {"id", "receivedAt", "aiCheck"}. checker.check(image_bytes, category) returns
    an aiCheck dict (see evaluate_ai_check). Only a hard moderation hit stops the
    report (ApiError 422, nothing stored); no checker or a failing one gives
    status "unavailable" and the report is still saved."""
    fixed_now = now          # a caller-supplied time (tests, replay) is used as given
    now = now or utcnow()
    if not isinstance(body, dict):
        raise ApiError(400, "Invalid request body")

    lat = _number(body.get("lat"), "lat", -90, 90)
    lng = _number(body.get("lng"), "lng", -180, 180)
    accuracy = None
    if body.get("accuracy") is not None:
        accuracy = _number(body["accuracy"], "accuracy", 0, 1e6)
    location = _validate_location(body, lat, lng)   # {} for a legacy payload
    captured_at = parse_iso(body.get("capturedAt"))
    category = normalize_category(body.get("category"))   # before the photo, so a bad one is rejected cheaply
    device_id = clean_device_id(body.get("deviceId"))     # None if missing or malformed: ignored
    image = _decode_image(body.get("image"))

    ai_check = _run_check(checker, image, category, now)   # before anything is stored
    report_id = uuid.uuid4().hex
    image_key = "reports/%s.jpg" % report_id
    item = {
        "id": report_id,
        "lat": lat,
        "lng": lng,
        "accuracy": accuracy,
        # Phone clock: shown to the officer for reference, never used for maths.
        "capturedAt": to_iso(captured_at) if captured_at else None,
        # Server clock: this is the time that counts for "days open". Set again just
        # before the write (below), so a slow photo check cannot back-date the report.
        "receivedAt": to_iso(now),
        "imageKey": image_key,
        "category": category,
        "aiCheck": ai_check,
    }
    item.update(location)
    if device_id:
        # Random id kept in the reporter's browser. Stored so repeat reports from
        # one phone count once; the API only ever returns how many there are.
        item["deviceId"] = device_id
    store.put_image(image_key, image)   # photo first, so a report never points at nothing
    item["receivedAt"] = to_iso(fixed_now or utcnow())
    store.put_report(item)
    return {"id": report_id, "receivedAt": item["receivedAt"], "aiCheck": public_ai_check(ai_check)}


# -------------------------------------------------------------------- hotspots

def haversine_m(lat1, lng1, lat2, lng2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = p2 - p1
    dlmb = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlmb / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def _split_items(items):
    """(reports, clears, voided_ids). An item without "type" is a report; an
    unknown type is ignored."""
    reports, clears, voided = [], [], set()
    for item in items:
        if not isinstance(item, dict):
            continue
        kind = item.get("type")
        if kind is None or kind == "report":
            reports.append(item)
        elif kind == "clear":
            clears.append(item)
        elif kind == "void":
            if isinstance(item.get("targetId"), str):
                voided.add(item["targetId"])
    return reports, clears, voided


def _point(item):
    """(lat, lng) as floats, or None when missing or not a real number."""
    try:
        lat, lng = float(item["lat"]), float(item["lng"])
    except (KeyError, TypeError, ValueError):
        return None
    if math.isnan(lat) or math.isnan(lng):
        return None
    return lat, lng


def build_hotspots(items, now, radius_m=RADIUS_M):
    """Group reports into hotspots. items is everything list_reports() returns
    (reports, clear events, void events). Returns clusters (oldest first), each
    holding its members sorted by time. Greedy, in time order: a report joins the
    nearest OPEN hotspot within radius_m of its centre, otherwise it starts a new
    one. A clear event (not voided) closes the open hotspot whose first report id
    is its hotspotId, else the nearest open one within radius_m; an unknown clear
    is ignored. A closed hotspot never takes reports: a later report at the same
    place starts a new hotspot whose "times_cleared" counts the hotspots closed
    within radius_m of it. A void removes its clear as if it never happened.
    At equal times a report is handled before a clear."""
    raw_reports, raw_clears, voided = _split_items(items)
    events = []
    for r in raw_reports:
        received, point = parse_iso(r.get("receivedAt")), _point(r)
        if received is None or point is None:
            continue
        events.append((received, 0, {"report": r, "t": received, "lat": point[0], "lng": point[1]}))
    for c in raw_clears:
        cleared = parse_iso(c.get("clearedAt"))
        if cleared is None or c.get("id") in voided:
            continue
        events.append((cleared, 1, {"clear": c, "t": cleared}))
    events.sort(key=lambda e: (e[0], e[1]))   # stable: ties keep the input order

    clusters = []
    for _, kind, ev in events:
        if kind == 1:
            _apply_clear(clusters, ev, radius_m)
            continue
        best, best_d = None, radius_m
        for c in clusters:
            if c["status"] != "open":
                continue
            d = haversine_m(ev["lat"], ev["lng"], c["lat"], c["lng"])
            if d <= best_d:
                best, best_d = c, d
        if best is None:
            times_cleared = sum(1 for c in clusters if c["status"] == "cleared"
                                and haversine_m(ev["lat"], ev["lng"], c["lat"], c["lng"]) <= radius_m)
            clusters.append({"lat": ev["lat"], "lng": ev["lng"], "sum_lat": ev["lat"],
                             "sum_lng": ev["lng"], "members": [ev], "status": "open",
                             "times_cleared": times_cleared, "clear": None})
        else:
            best["members"].append(ev)
            best["sum_lat"] += ev["lat"]
            best["sum_lng"] += ev["lng"]
            best["lat"] = best["sum_lat"] / len(best["members"])
            best["lng"] = best["sum_lng"] / len(best["members"])
    return clusters


def _apply_clear(clusters, ev, radius_m):
    """Close the open cluster this clear event points at (see build_hotspots)."""
    event = ev["clear"]
    target_id = event.get("hotspotId")
    target = None
    if isinstance(target_id, str) and target_id:
        matches = [c for c in clusters if c["members"][0]["report"].get("id") == target_id]
        if matches:   # a known id: close that hotspot if it is still open, else ignore
            target = next((c for c in matches if c["status"] == "open"), None)
            if target is None:
                return
    if target is None:
        point = _point(event)
        if point is None:
            return
        best_d = radius_m
        for c in clusters:
            if c["status"] != "open":
                continue
            d = haversine_m(point[0], point[1], c["lat"], c["lng"])
            if d <= best_d:
                target, best_d = c, d
    if target is None:
        return
    target["status"] = "cleared"
    target["clear"] = {"id": event.get("id"), "t": ev["t"], "event": event}


# ------------------------------------------------------------ priority score

def report_category(report):
    """"burning" only if the stored category says so. Older reports (no category)
    and any odd stored value count as a dump."""
    return "burning" if report.get("category") == "burning" else DEFAULT_CATEGORY


def count_reporters(reports):
    """Distinct reporters in a hotspot. Each device id counts once, so five
    reports from one phone are one reporter. A report with no (valid) device id
    counts as its own reporter, because we cannot tell those people apart."""
    devices, anonymous = set(), 0
    for r in reports:
        device_id = clean_device_id(r.get("deviceId"))
        if device_id is None:
            anonymous += 1
        else:
            devices.add(device_id)
    return len(devices) + anonymous


def priority_band(points):
    """Band name for a score: the first entry of PRIORITY_BANDS whose minimum is reached."""
    for name, minimum in PRIORITY_BANDS:
        if points >= minimum:
            return name
    return PRIORITY_BANDS[-1][0]


def _round_half_up(x):
    """2.5 -> 3 (Python's round() would give 2), so the breakdown matches a calculator."""
    return int(math.floor(x + 0.5))


def _window_text(hours):
    """ACTIVE_WINDOW_HOURS in words for a label: 48 -> "2 days", 24 -> "day", 36 -> "36 hours"."""
    if hours % 24 == 0:
        days = int(hours // 24)
        return "day" if days == 1 else "%d days" % days
    return "hour" if hours == 1 else "%g hours" % hours


def _factor(value):
    """A share of the points to keep, forced into 0..1 so the AI can never add points."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or math.isnan(value):
        return 1.0
    return min(max(float(value), 0.0), 1.0)


def _ai_evidence_label(status, seen):
    """Words for the "Photo attached" part: what the AI saw, never a claim it did not make.
    seen is (waste, fire): the highest label confidences among the photos that set the status."""
    waste, fire = seen
    if status == "verified":
        waste_seen, fire_seen = waste >= DUMP_VERIFIED_MIN, fire >= BURNING_VERIFIED_MIN
        if waste_seen and fire_seen:
            return "Photo attached, AI sees waste and fire or smoke"
        if waste_seen:
            return "Photo attached, AI confirms waste"
        if fire_seen:
            return "Photo attached, AI sees fire or smoke"
        return "Photo attached, AI check passed"
    if status == "unverified":
        return "Photo attached, AI could not fully confirm"
    if status == "unclear":
        if fire >= UNVERIFIED_MIN:
            return "Photo attached, AI sees fire or smoke, not waste"
        return "Photo attached, AI does not see waste or fire"
    return "Photo attached"
def _ai_burning_label(status, seen):
    """Words for the "Burning reported" part, from what the AI saw in the burning reports' photos."""
    waste, fire = seen
    if status == "verified":
        return "Burning reported, AI sees fire or smoke"
    if status == "unverified":
        if fire >= UNVERIFIED_MIN:
            return "Burning reported, AI only partly sees fire"
        if waste >= UNVERIFIED_MIN:
            return "Burning reported, AI sees waste but no fire"
    return "Burning reported, not confirmed in the photo"
def compute_priority(days_open, reporters, hours_since_last, burning, has_photo,
                     evidence_factor=1.0, burning_factor=1.0,
                     evidence_status=None, burning_status=None,
                     evidence_seen=(0.0, 0.0), burning_seen=(0.0, 0.0), times_cleared=0):
    """The priority score, 0 to 100. Pure: the same inputs always give the same
    answer, with no clock, no storage and no AWS.
    evidence_factor and burning_factor (0 to 1) are the share of the evidence and
    burning points kept after the AI photo check; the statuses and the
    (waste, fire) confidences in evidence_seen and burning_seen only choose the
    wording of the labels. The defaults keep every point, as before the check existed.

    times_cleared is how often officers cleared this spot before it was reported
    again; it earns the recurrence points (all of them at RECURRENCE_FULL_CLEARS).

    Returns {"priority", "priorityBand", "priorityBreakdown"}. The breakdown has
    one {"key", "label", "points", "max"} entry per factor (zero-point ones too),
    each rounded to a whole number, and the entries add up to exactly "priority".
    """
    w = SCORE_WEIGHTS

    age_days = min(max(days_open, 0), AGE_FULL_DAYS)
    age_points = _round_half_up(w["age"] * age_days / AGE_FULL_DAYS)
    whole_days = int(math.floor(max(days_open, 0)))
    if whole_days < 1:
        age_label = "Open for less than a day"
    elif whole_days == 1:
        age_label = "Open for 1 day"
    else:
        age_label = "Open for %d days" % whole_days

    # The first reporter earns nothing: the score rewards a second, independent confirmation.
    extra = min(max(reporters - 1, 0), REPORTERS_FULL_EXTRA)
    reporter_points = _round_half_up(w["reporters"] * extra / REPORTERS_FULL_EXTRA)
    if reporters <= 1:
        reporter_label = "1 reporter, no second confirmation yet"
    else:
        reporter_label = "%d independent reporters" % reporters

    window = _window_text(ACTIVE_WINDOW_HOURS)
    active = hours_since_last <= ACTIVE_WINDOW_HOURS
    active_label = ("Reported again in the last %s" if active else "No new report in the last %s") % window

    ev_points = _round_half_up(w["evidence"] * _factor(evidence_factor)) if has_photo else 0
    burn_points = _round_half_up(w["burning"] * _factor(burning_factor)) if burning else 0
    evidence_label = _ai_evidence_label(evidence_status, evidence_seen)
    if burning and burning_status in ("verified", "unverified", "unclear"):
        burning_label = _ai_burning_label(burning_status, burning_seen)
    else:
        burning_label = "Waste burning: smoke and health risk" if burning else "Not reported as burning"
    times_cleared = times_cleared if isinstance(times_cleared, int) and not isinstance(times_cleared, bool) else 0
    times_cleared = max(times_cleared, 0)
    recurrence_points = _round_half_up(w["recurrence"] * min(times_cleared, RECURRENCE_FULL_CLEARS)
                                       / RECURRENCE_FULL_CLEARS)
    if times_cleared < 1:
        recurrence_label = "Not reported again after clearing"
    else:
        recurrence_label = "Came back after being cleared %s" % (
            "1 time" if times_cleared == 1 else "%d times" % times_cleared)
    parts = [
        ("age", age_points, age_label),
        ("reporters", reporter_points, reporter_label),
        ("active", w["active"] if active else 0, active_label),
        ("burning", burn_points, burning_label),
        ("evidence", ev_points, evidence_label if has_photo else "No photo"),
        ("recurrence", recurrence_points, recurrence_label),
    ]
    breakdown = [{"key": key, "label": label, "points": points, "max": w[key]}
                 for key, points, label in parts]
    total = max(0, min(100, sum(p["points"] for p in breakdown)))
    return {"priority": total, "priorityBand": priority_band(total), "priorityBreakdown": breakdown}


# ------------------------------------------------------------ AI in the score
def _best_ai(statuses, factors):
    """The most favourable (factor, status) among statuses, where None (no check)
    keeps every point like "unavailable". Ties go to "verified", so the label can say so."""
    best = None
    for status in statuses:
        key = (factors[status] if status else 1.0, status == "verified")
        if best is None or key > best[0]:
            best = (key, status)
    return best[0][0], best[1]


def _ai_seen(checks, status):
    """(waste, fire): the highest label confidences among the checks with this status."""
    same = [c for c in checks if c and c["status"] == status]
    return (max([c["wasteConfidence"] for c in same] or [0.0]),
            max([c["fireConfidence"] for c in same] or [0.0]))
def _ai_summary(checks):
    """One sanitised aiCheck summary for a hotspot from its reports' checks, or None
    when no report has one. Status is the most favourable one; numbers are the
    highest; the reason comes only from the report with the highest severity."""
    if not checks:
        return None
    _, status = _best_ai([c["status"] for c in checks], AI_EVIDENCE_FACTOR)
    rated = [c for c in checks if c["severity"] is not None]
    top = max(rated, key=lambda c: c["severity"]) if rated else None
    return {
        "status": status,
        "wasteConfidence": max(c["wasteConfidence"] for c in checks),
        "fireConfidence": max(c["fireConfidence"] for c in checks),
        "facesVisible": max(c["facesVisible"] for c in checks),
        "severity": top["severity"] if top else None,
        "reason": top["reason"] if top else None,
    }


# ------------------------------------------------------------ officer map data

def _hand_placed(report):
    offset = report.get("pinOffsetMeters")
    return (report.get("locationSource") == "manual"
            or (isinstance(offset, (int, float)) and not isinstance(offset, bool)
                and offset > HAND_PLACED_OFFSET_M))
def get_hotspots(store, now=None, radius_m=RADIUS_M):
    """What the officer map needs. daysOpen counts from the FIRST report until now
    (until the clear for a cleared hotspot); reportedSpanDays is first report ->
    last. Each hotspot carries its status ("open" or "cleared"), category,
    reporter count, timesCleared and priority score. The list holds every open
    hotspot, most urgent first (priority, then daysOpen), followed by the
    hotspots cleared in the last CLEARED_WINDOW_DAYS days, newest clear first.
    "stats" summarises the same window."""
    now = now or utcnow()
    items = store.list_reports()
    reports = [i for i in items if isinstance(i, dict) and i.get("type") in (None, "report")]
    clusters = build_hotspots(items, now, radius_m)
    window_start = now - timedelta(days=CLEARED_WINDOW_DAYS)

    hotspots = []
    for c in clusters:
        members = c["members"]
        first, last = members[0], members[-1]
        cleared = c["status"] == "cleared"
        end = c["clear"]["t"] if cleared else now    # a cleared hotspot stops ageing at its clear
        if cleared and end < window_start:
            continue
        with_photo = [m for m in members if m["report"].get("imageKey")]
        recent = with_photo[-MAX_PHOTOS_PER_HOTSPOT:][::-1]
        # The score uses the same rounded daysOpen the API returns, so anyone can re-add the breakdown.
        days_open = round(max(0.0, (end - first["t"]).total_seconds()) / 86400.0, 2)
        hours_since_last = max(0.0, (end - last["t"]).total_seconds()) / 3600.0
        # A report may carry an "aiCheck" (see evaluate_ai_check). It may only LOWER
        # the evidence and burning points, never raise them: a hotspot takes the most
        # favourable status among its photo reports (evidence) and its burning reports
        # (burning). "unavailable" or a missing aiCheck changes nothing.
        checks = [sanitize_ai_check(m["report"].get("aiCheck")) for m in members]
        category = ("burning" if any(report_category(m["report"]) == "burning" for m in members)
                    else DEFAULT_CATEGORY)
        has_photo = bool(with_photo)
        ev_factor, ev_status = _best_ai(
            [(c or {}).get("status") for m, c in zip(members, checks) if m["report"].get("imageKey")],
            AI_EVIDENCE_FACTOR) if has_photo else (1.0, None)
        burn_reports = [(c or {}).get("status") for m, c in zip(members, checks)
                        if report_category(m["report"]) == "burning"]
        burn_factor, burn_status = _best_ai(burn_reports, AI_BURNING_FACTOR) if burn_reports else (1.0, None)
        ev_seen = _ai_seen([c for m, c in zip(members, checks) if m["report"].get("imageKey")], ev_status)
        burn_seen = _ai_seen([c for m, c in zip(members, checks) if report_category(m["report"]) == "burning"],
                             burn_status)
        reporters = count_reporters([m["report"] for m in members])
        hotspot = {
            "id": first["report"].get("id"),
            "status": c["status"],
            "timesCleared": c["times_cleared"],
            "lat": round(c["lat"], 6),
            "lng": round(c["lng"], 6),
            "reportCount": len(members),
            "firstReportedAt": to_iso(first["t"]),
            "lastReportedAt": to_iso(last["t"]),
            "daysOpen": days_open,
            "reportedSpanDays": round((last["t"] - first["t"]).total_seconds() / 86400.0, 2),
            "images": [store.image_url(m["report"]["imageKey"]) for m in recent],
            "demo": all(bool(m["report"].get("seed")) for m in members),
            "handPlaced": any(_hand_placed(m["report"]) for m in members),
            "category": category,
            "reporters": reporters,    # a count only: device ids are never returned
            "aiCheck": _ai_summary([c for c in checks if c]),   # None when no report was checked
        }
        hotspot.update(compute_priority(days_open, reporters, hours_since_last,
                                        category == "burning", has_photo,
                                        ev_factor, burn_factor, ev_status, burn_status,
                                        ev_seen, burn_seen, c["times_cleared"]))
        if cleared:
            event = c["clear"]["event"]
            image_key = event.get("afterImageKey")
            hotspot.update({
                "clearedAt": to_iso(c["clear"]["t"]),
                "daysToClear": days_open,
                "note": _clean_text(event.get("note"), CLEAR_NOTE_MAX),
                "afterImage": store.image_url(image_key) if isinstance(image_key, str) and image_key else None,
                "afterCheck": sanitize_after_check(event.get("afterCheck")),
            })
        hotspots.append(hotspot)
    open_spots = sorted((h for h in hotspots if h["status"] == "open"),
                        key=lambda h: (-h["priority"], -h["daysOpen"]))
    cleared_spots = sorted((h for h in hotspots if h["status"] == "cleared"),
                           key=lambda h: h["clearedAt"], reverse=True)
    hotspots = open_spots + cleared_spots
    return {
        "generatedAt": to_iso(now),
        "totalReports": len(reports),
        "radiusMeters": radius_m,
        "priorityBands": [{"name": name, "min": minimum} for name, minimum in PRIORITY_BANDS],
        "stats": compute_stats(open_spots, cleared_spots, now),
        "hotspots": hotspots,
    }


def compute_stats(open_spots, cleared_spots, now):
    """Header numbers for the officer page, from the open list and the cleared
    list (already limited to the cleared window)."""
    week_start = to_iso(now - timedelta(days=7))
    days = sorted(h["daysToClear"] for h in cleared_spots)
    median = None
    if days:
        mid = len(days) // 2
        median = days[mid] if len(days) % 2 else round((days[mid - 1] + days[mid]) / 2, 2)
    return {
        "open": len(open_spots),
        "clearedLast7Days": sum(1 for h in cleared_spots if h["clearedAt"] >= week_start),
        "clearedLast30Days": len(cleared_spots),
        "medianDaysToClear": median,
        "chronicSpots": sum(1 for h in open_spots if h["timesCleared"] >= 1),
    }


# ------------------------------------------------------------ clear and undo

def evaluate_after_check(labels, moderation_labels, faces, now=None):
    """The stored "afterCheck" for an officer's after photo, from Rekognition-shaped
    lists (None = that call failed). status is "clear" (no waste label at or above
    AFTER_CLEAR_BELOW), "still_waste" (one at or above AFTER_STILL_WASTE_MIN),
    "unclear" (in between) or "unavailable" (labels or moderation missing). Soft
    only: raises ApiError(422) for a hard moderation hit and nothing else."""
    if is_hard_moderation(moderation_labels):
        raise ApiError(422, AI_PHOTO_REJECTED)
    label_items, moderation_items = _items(labels), _items(moderation_labels)
    if label_items is None or moderation_items is None:
        return unavailable_after_check(now)
    best = _family_confidences(label_items)
    waste = _family_max(best, AI_WASTE_LABELS)
    face_items = _items(faces)
    top = [{"name": n, "confidence": c} for n, c in sorted(best.items(), key=lambda kv: (-kv[1], kv[0]))
           if c > 0 and n in AI_WASTE_LABELS][:AI_MAX_TOP_LABELS]
    if waste >= AFTER_STILL_WASTE_MIN:
        status = "still_waste"
    elif waste >= AFTER_CLEAR_BELOW:
        status = "unclear"
    else:
        status = "clear"
    return {
        "status": status,
        "wasteConfidence": waste,
        "topLabels": top,
        "facesVisible": _count_faces(face_items, None) if face_items is not None else 0,
        "moderationFlag": any(_confidence(m.get("Confidence")) > 0 for m in moderation_items),
        "model": "rekognition",
        "checkedAt": to_iso(now or utcnow()),
    }


def unavailable_after_check(now=None):
    """The after photo was not checked (no checker, or the check could not finish)."""
    return {"status": "unavailable", "wasteConfidence": 0.0, "topLabels": [], "facesVisible": 0,
            "moderationFlag": False, "model": None, "checkedAt": to_iso(now or utcnow())}


def sanitize_after_check(value):
    """A stored afterCheck in the exact stored shape, or None when missing or invalid."""
    if not isinstance(value, dict) or value.get("status") not in AFTER_STATUSES:
        return None
    labels = []
    for entry in (value.get("topLabels") if isinstance(value.get("topLabels"), list) else [])[:AI_MAX_TOP_LABELS]:
        name = entry.get("name") if isinstance(entry, dict) else None
        if isinstance(name, str) and name in AI_WASTE_LABELS:
            labels.append({"name": name, "confidence": _confidence(entry.get("confidence"))})
    faces = value.get("facesVisible")
    faces = int(faces) if isinstance(faces, (int, float)) and not isinstance(faces, bool) \
        and not math.isnan(faces) and 0 <= faces <= 99 else 0
    checked = parse_iso(value.get("checkedAt"))
    return {
        "status": value["status"],
        "wasteConfidence": _confidence(value.get("wasteConfidence")),
        "topLabels": labels,
        "facesVisible": faces,
        "moderationFlag": value.get("moderationFlag") is True,
        "model": _clean_text(value.get("model"), 80),
        "checkedAt": to_iso(checked) if checked else None,
    }


def _run_after_check(checker, image, now):
    """The after-photo check, soft: a hard moderation hit (ApiError) is passed on, any
    other problem, or a checker without check_after, means "unavailable"."""
    check = getattr(checker, "check_after", None)
    if check is None:
        return unavailable_after_check(now)
    try:
        result = sanitize_after_check(check(image))
    except ApiError:
        raise
    except Exception:
        result = None
    return result or unavailable_after_check(now)


def clean_note(value):
    """The officer's note as plain one-line text (control characters and angle
    brackets removed, spaces collapsed, at most CLEAR_NOTE_MAX characters), or None
    when empty. Anything that is not text is a 400."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ApiError(400, "note must be text")
    return _clean_text(value, CLEAR_NOTE_MAX)


class _WithEvent:
    """A read-only view of the store with one extra item, so the answer to a clear
    or undo shows the new state even if the table read is not yet consistent."""

    def __init__(self, store, item, items):
        self._store, self._item, self._items = store, item, items

    def list_reports(self):
        return self._items + [self._item]

    def image_url(self, key):
        return self._store.image_url(key)


def _check_hotspot_id(hotspot_id):
    if not isinstance(hotspot_id, str) or not HOTSPOT_ID_PATTERN.fullmatch(hotspot_id):
        raise ApiError(400, "Invalid hotspot id")
    return hotspot_id


def _find_cluster(items, hotspot_id, now):
    for cluster in build_hotspots(items, now):
        if cluster["members"][0]["report"].get("id") == hotspot_id:
            return cluster
    raise ApiError(404, "Hotspot not found")


def _updated(store, item, items, hotspot_id, now):
    data = get_hotspots(_WithEvent(store, item, items), now)
    hotspot = next((h for h in data["hotspots"] if h["id"] == hotspot_id), None)
    return {"hotspot": hotspot, "stats": data["stats"]}


def clear_hotspot(hotspot_id, body, store, now=None, checker=None):
    """Officer marks an open hotspot as cleared. body: {"note"?, "image"? (JPEG, data
    URL or base64)}. Stores one immutable "clear" event (id clear-<hotspotId>-<n>,
    n = clear events already stored for it, voided or not; the conditional write in
    store.put_event makes two simultaneous clears produce one) and returns
    {"hotspot", "stats"}. ApiError: 400 bad input, 404 unknown hotspot, 409 already
    cleared or lost a race (Conflict), 422 hard moderation hit on the photo."""
    now = now or utcnow()
    _check_hotspot_id(hotspot_id)
    if body is None:
        body = {}
    if not isinstance(body, dict):
        raise ApiError(400, "Invalid request body")
    note = clean_note(body.get("note"))
    image = _decode_image(body["image"]) if body.get("image") is not None else None

    items = store.list_reports()
    cluster = _find_cluster(items, hotspot_id, now)
    if cluster["status"] != "open":
        raise ApiError(409, "This hotspot is already cleared")
    after_check = _run_after_check(checker, image, now) if image is not None else None   # before anything is stored
    seen = sum(1 for i in items if isinstance(i, dict) and i.get("type") == "clear"
               and i.get("hotspotId") == hotspot_id)
    clear_id = "clear-%s-%d" % (hotspot_id, seen)
    event = {
        "id": clear_id,
        "type": "clear",
        "hotspotId": hotspot_id,
        "lat": round(cluster["lat"], 6),
        "lng": round(cluster["lng"], 6),
        "clearedAt": to_iso(now),
    }
    if all(m["report"].get("seed") for m in cluster["members"]):
        event["seed"] = True    # a clear on demo data is demo data, so seed.py can remove it
    if note:
        event["note"] = note
    if image is not None:
        # A random suffix, so a clear that loses the race cannot overwrite the winner's photo.
        event["afterImageKey"] = "clears/%s-%s.jpg" % (clear_id, uuid.uuid4().hex[:8])
        event["afterCheck"] = after_check
        store.put_image(event["afterImageKey"], image)   # photo first, so an event never points at nothing
    store.put_event(event)
    return _updated(store, event, items, hotspot_id, now)


def unclear_hotspot(hotspot_id, store, now=None):
    """Undo: voids the clear that currently closes this hotspot by adding an immutable
    "void" event (id void-<clearId>, written conditionally). Returns {"hotspot", "stats"}.
    ApiError: 400 bad id, 404 unknown hotspot, 409 not cleared or already undone."""
    now = now or utcnow()
    _check_hotspot_id(hotspot_id)
    items = store.list_reports()
    cluster = _find_cluster(items, hotspot_id, now)
    clear_id = (cluster["clear"] or {}).get("id")
    if cluster["status"] != "cleared" or not isinstance(clear_id, str) or not clear_id:
        raise ApiError(409, "This hotspot is not cleared")
    event = {"id": "void-%s" % clear_id, "type": "void", "targetId": clear_id, "voidedAt": to_iso(now)}
    if cluster["clear"]["event"].get("seed"):
        event["seed"] = True    # undoing a demo clear is demo data too
    store.put_event(event)
    return _updated(store, event, items, hotspot_id, now)
