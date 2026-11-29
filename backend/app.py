"""AWS Lambda entry point (API Gateway HTTP API, payload format 2.0).

POST /api/reports   citizen uploads a photo + GPS + time, a category (dump or
                    burning, default dump) and an optional anonymous deviceId
GET  /api/hotspots  officer map data: hotspots with a priority score and its
                    breakdown (needs the X-Officer-Key header)
POST /api/hotspots/{id}/clear    officer marks a hotspot cleared (note and after
                    photo optional); X-Officer-Key checked before anything else
POST /api/hotspots/{id}/unclear  officer undoes the latest clear of a hotspot
"""
import base64
import concurrent.futures
import json
import logging
import math
import os
import re
from decimal import Decimal

import core

logger = logging.getLogger()
logger.setLevel(logging.INFO)

MAX_BODY_BYTES = 4 * 1024 * 1024
PHOTO_LINK_SECONDS = 3600
REKOGNITION_MIN_CONFIDENCE = 50
REKOGNITION_WAIT_SECONDS = 6      # all three calls together; each call also has its own client timeouts
BEDROCK_WAIT_SECONDS = 5
HOTSPOT_ACTION = re.compile(r"/api/hotspots/([^/]{1,100})/(clear|unclear)")
DEFAULT_SEVERITY_MODEL = "global.amazon.nova-2-lite-v1:0"
SEVERITY_PROMPT = (
    "You are checking a citizen's photo for a city waste report. Reply with one JSON object "
    "and nothing else, with exactly these keys: "
    '"category" (one of garbage_dump, waste_burning, not_waste, unclear), '
    '"confidence" (number from 0 to 1), "severity" (whole number from 1 to 5, 5 is the worst), '
    '"waste_types" (list of at most 5 short words such as plastic or construction_debris), '
    '"is_fire_visible" (true or false), "reason" (one short sentence).')
SEVERITY_CATEGORIES = ("garbage_dump", "waste_burning", "not_waste", "unclear")


def _to_dynamo(value):
    """Floats become Decimals, at any depth (DynamoDB rejects floats, and aiCheck is a nested dict)."""
    if isinstance(value, dict):
        return {k: _to_dynamo(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_to_dynamo(v) for v in value]
    return Decimal(str(value)) if isinstance(value, float) else value


def _from_dynamo(value):
    """Decimals become floats, at any depth, so json.dumps and the maths in core.py work."""
    if isinstance(value, dict):
        return {k: _from_dynamo(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_from_dynamo(v) for v in value]
    return float(value) if isinstance(value, Decimal) else value


class AwsStore:
    """DynamoDB for reports, S3 for photos."""

    def __init__(self):
        import boto3                      # imported here so tests need no boto3
        from botocore.config import Config
        region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
        self._table = boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])
        self._bucket = os.environ.get("IMAGE_BUCKET")
        # "virtual" makes signed photo links use the regional host (bucket.s3.<region>...);
        # the default builds the global host, which new buckets reject with HTTP 400.
        self._s3 = boto3.client("s3", region_name=region,
                                config=Config(signature_version="s3v4",
                                              s3={"addressing_style": "virtual"}))

    def put_report(self, item):
        self._table.put_item(Item=_to_dynamo(item))

    def put_image(self, key, data):
        self._s3.put_object(Bucket=self._bucket, Key=key, Body=data, ContentType="image/jpeg")

    def put_event(self, item):
        """A clear or void event. The write only succeeds if the id is new, so two
        simultaneous clears (same id) cannot both be stored: the loser gets Conflict."""
        from botocore.exceptions import ClientError
        try:
            self._table.put_item(Item=_to_dynamo(item), ConditionExpression="attribute_not_exists(id)")
        except ClientError as err:
            if err.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
                raise core.Conflict("id already exists") from None
            raise

    def list_reports(self):
        items, kwargs = [], {}
        while True:
            resp = self._table.scan(ConsistentRead=True, **kwargs)
            items.extend(_from_dynamo(i) for i in resp.get("Items", []))
            last = resp.get("LastEvaluatedKey")
            if not last:
                return items
            kwargs["ExclusiveStartKey"] = last

    def image_url(self, key):
        return self._s3.generate_presigned_url(
            "get_object", Params={"Bucket": self._bucket, "Key": key},
            ExpiresIn=PHOTO_LINK_SECONDS)


_store = None


def get_store():
    global _store
    if _store is None:
        _store = AwsStore()
    return _store


def parse_severity_reply(text):
    """(severity 1 to 5, one-sentence reason) from a model reply, or None if the reply
    cannot be trusted. Model output is untrusted: strip a ```json fence, take the first
    {...}, check every field and the category, clamp severity, cap the strings."""
    if not isinstance(text, str):
        return None
    start = text.find("{")
    if start < 0:
        return None
    try:
        data, _ = json.JSONDecoder().raw_decode(text[start:])
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("category") not in SEVERITY_CATEGORIES:
        return None

    def number(v):
        return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)

    if not number(data.get("confidence")) or not number(data.get("severity")):
        return None
    waste_types = data.get("waste_types", [])
    if not isinstance(waste_types, list) or not all(isinstance(t, str) for t in waste_types[:5]):
        return None
    if not isinstance(data.get("is_fire_visible", False), bool) or not isinstance(data.get("reason"), str):
        return None
    severity = min(5, max(1, int(round(data["severity"]))))
    return severity, data["reason"]


class AwsPhotoChecker:
    """Amazon Rekognition photo check. check(image_bytes, category) returns an aiCheck
    dict (see core.evaluate_ai_check). The three Rekognition calls run in parallel;
    a call that fails or runs out of time counts as "no answer" and core decides what
    that means (never an error for the citizen). Only a hard moderation hit raises
    core.ApiError(422). With a Bedrock client, a display-only severity is added."""

    def __init__(self, rekognition=None, bedrock=None, severity_model=DEFAULT_SEVERITY_MODEL):
        self._rek = rekognition
        self._bedrock = bedrock
        self._model = severity_model
        if rekognition is None:
            import boto3                  # imported here so tests need no boto3
            from botocore.config import Config
            self._rek = boto3.client("rekognition", config=Config(
                connect_timeout=2, read_timeout=4, retries={"max_attempts": 1}))

    @staticmethod
    def _safely(name, fn, key):
        """The list under `key` in fn()'s answer, or None. Logs only the exception class."""
        try:
            answer = fn()
            value = answer.get(key) if isinstance(answer, dict) else None
            if not isinstance(value, list):
                raise TypeError("unexpected response")
            return value
        except Exception as err:
            logger.warning("AI check %s failed: %s", name, type(err).__name__)
            return None

    def _rekognition(self, image):
        photo = {"Bytes": image}
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=3)
        try:
            jobs = {
                "labels": pool.submit(self._safely, "labels", lambda: self._rek.detect_labels(
                    Image=photo, MinConfidence=REKOGNITION_MIN_CONFIDENCE), "Labels"),
                "moderation": pool.submit(self._safely, "moderation", lambda: self._rek.detect_moderation_labels(
                    Image=photo, MinConfidence=REKOGNITION_MIN_CONFIDENCE), "ModerationLabels"),
                "faces": pool.submit(self._safely, "faces", lambda: self._rek.detect_faces(Image=photo), "FaceDetails"),
            }
            concurrent.futures.wait(jobs.values(), timeout=REKOGNITION_WAIT_SECONDS)
            return {name: (job.result() if job.done() else None) for name, job in jobs.items()}
        finally:
            pool.shutdown(wait=False)     # never wait for a slow call: the report must still be saved

    def check_after(self, image):
        """The afterCheck dict for an officer's after photo (see core.evaluate_after_check).
        Same three parallel calls as check(); only a hard moderation hit raises."""
        got = self._rekognition(image)
        return core.evaluate_after_check(got["labels"], got["moderation"], got["faces"])

    def _severity(self, image):
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        try:
            def ask():
                reply = self._bedrock.converse(
                    modelId=self._model,
                    messages=[{"role": "user", "content": [
                        {"image": {"format": "jpeg", "source": {"bytes": image}}},
                        {"text": SEVERITY_PROMPT}]}],
                    inferenceConfig={"maxTokens": 300, "temperature": 0})
                return parse_severity_reply(reply["output"]["message"]["content"][0]["text"])
            return pool.submit(ask).result(timeout=BEDROCK_WAIT_SECONDS)
        except Exception as err:
            logger.warning("AI severity failed: %s", type(err).__name__)
            return None
        finally:
            pool.shutdown(wait=False)

    def check(self, image, category):
        got = self._rekognition(image)
        ai_check = core.evaluate_ai_check(category, got["labels"], got["moderation"], got["faces"])
        if self._bedrock is not None and ai_check["status"] != "unavailable":
            result = self._severity(image)
            if result:
                ai_check = core.apply_severity(ai_check, result[0], result[1], self._model)
        return ai_check


_checker = None


def get_checker():
    """The photo checker for this Lambda, or None if it cannot be made (reports are then
    saved with status "unavailable"). Bedrock severity is off unless AI_SEVERITY is "on"."""
    global _checker
    if _checker is None:
        try:
            bedrock = None
            if os.environ.get("AI_SEVERITY", "off").strip().lower() == "on":
                import boto3
                from botocore.config import Config
                bedrock = boto3.client("bedrock-runtime", config=Config(
                    connect_timeout=2, read_timeout=BEDROCK_WAIT_SECONDS, retries={"max_attempts": 0}))
            _checker = AwsPhotoChecker(bedrock=bedrock,
                                       severity_model=os.environ.get("AI_SEVERITY_MODEL") or DEFAULT_SEVERITY_MODEL)
        except Exception as err:
            logger.warning("AI checker unavailable: %s", type(err).__name__)
    return _checker


def _response(status, payload):
    return {
        "statusCode": status,
        "headers": {"content-type": "application/json", "cache-control": "no-store"},
        "body": json.dumps(payload),
    }


def _json_body(event, allow_empty=False):
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        try:
            raw = base64.b64decode(raw).decode("utf-8")
        except ValueError:
            raise core.ApiError(400, "Body must be JSON")
    if len(raw) > MAX_BODY_BYTES:
        raise core.ApiError(413, "Request is too large")
    if allow_empty and not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except ValueError:
        raise core.ApiError(400, "Body must be JSON")


def handler(event, context=None):
    http = (event.get("requestContext") or {}).get("http") or {}
    method = (http.get("method") or "").upper()
    path = event.get("rawPath") or ""
    try:
        if method == "POST" and path == "/api/reports":
            return _response(201, core.create_report(_json_body(event), get_store(), checker=get_checker()))
        if method == "GET" and path == "/api/hotspots":
            headers = event.get("headers") or {}
            if not core.check_officer_key(headers.get("x-officer-key"),
                                          os.environ.get("OFFICER_KEY")):
                return _response(401, {"error": "Officer key required"})
            return _response(200, core.get_hotspots(get_store()))
        action = HOTSPOT_ACTION.fullmatch(path) if method == "POST" else None
        if action:
            # Auth first: nothing else (body, id, store) is touched without the key.
            headers = event.get("headers") or {}
            if not core.check_officer_key(headers.get("x-officer-key"),
                                          os.environ.get("OFFICER_KEY")):
                return _response(401, {"error": "Officer key required"})
            hotspot_id, name = action.groups()
            if name == "clear":
                result = core.clear_hotspot(hotspot_id, _json_body(event, allow_empty=True),
                                            get_store(), checker=get_checker())
                after = (result["hotspot"] or {}).get("afterCheck") or {}
                logger.info("clear %s afterCheck=%s", hotspot_id, after.get("status", "none"))
            else:
                result = core.unclear_hotspot(hotspot_id, get_store())
                logger.info("unclear %s", hotspot_id)
            return _response(200, result)
        return _response(404, {"error": "Not found"})
    except core.Conflict:
        return _response(409, {"error": "Someone else just changed this hotspot. Refresh and try again."})
    except core.ApiError as err:
        return _response(err.status, {"error": err.message})
    except Exception:
        logger.exception("Unhandled error")
        return _response(500, {"error": "Something went wrong"})
