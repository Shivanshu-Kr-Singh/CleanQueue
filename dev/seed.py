"""Fill the map with DEMO reports so the officer view has something to show.

    python3 dev/seed.py --local            # into dev/data/ (for dev/server.py)
    python3 dev/seed.py --table NAME       # into a deployed DynamoDB table (needs boto3 + AWS login)
    python3 dev/seed.py --local --clear    # remove the demo reports and add none
    python3 dev/seed.py --table NAME --clear

Every seeded report is flagged "seed": true and has no photo. The officer popup
labels them as demo data. These are made-up points scattered around well-known
parts of Delhi, NOT real dump sites.

Each run REPLACES the earlier demo reports: it removes only the items flagged
"seed": true and then adds a fresh batch, so running it twice never doubles the
data. Real reports (no "seed" flag) are never touched. --clear does the removal
only. The script prints how many demo items it removed and added.

The demo reports also carry a category (about 1 in 5 is "burning") and random
anonymous device ids, so the priority score has something to show: a few old
spots reported by many different people, a few fresh burning ones, a few old
spots with a single report.
Each demo report also carries a MADE-UP "aiCheck" (a mix of verified, unverified,
unclear and a few unavailable, with "model": "demo"; two show a face). No photo was
ever checked: the officer popup says so.
"""
import argparse
import json
import os
import random
import sys
import uuid
from datetime import timedelta
from decimal import Decimal

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "backend"))

import core  # noqa: E402

# Approximate centres of localities, used only to scatter demo points.
AREAS = [
    ("Seelampur", 28.6700, 77.2700), ("Shaheen Bagh", 28.5560, 77.3010),
    ("Mundka", 28.6830, 77.0310), ("Dwarka", 28.5810, 77.0510),
    ("Rohini", 28.7150, 77.1230), ("Karol Bagh", 28.6510, 77.1900),
    ("Lajpat Nagar", 28.5680, 77.2430), ("Mayur Vihar", 28.6090, 77.2950),
    ("Bawana", 28.7980, 77.0340), ("Narela", 28.8530, 77.0930),
    ("Sangam Vihar", 28.5000, 77.2400), ("Janakpuri", 28.6290, 77.0870),
    ("Pitampura", 28.6990, 77.1310), ("Okhla", 28.5355, 77.2710),
    ("Shahdara", 28.6730, 77.2890), ("Najafgarh", 28.6090, 76.9790),
]
SPOTS = 34
SCATTER_DEG = 0.012      # about 1.3 km around each locality centre
JITTER_DEG = 0.0003      # about 30 m between reports of the same spot


def make_reports(seed, now):
    """The demo reports. Where and when come from random.Random(seed); who reported
    and what they saw come from a second random stream (see assign_people)."""
    rng = random.Random(seed)
    spots = []
    for _ in range(SPOTS):
        _, base_lat, base_lng = rng.choice(AREAS)
        lat = base_lat + rng.uniform(-SCATTER_DEG, SCATTER_DEG)
        lng = base_lng + rng.uniform(-SCATTER_DEG, SCATTER_DEG)
        age_days = rng.choice([0.2, 0.8, 1.5, 2.5, 4, 6, 9, 12, 16, 21, 28, 40])
        count = max(1, min(14, int(rng.expovariate(1 / 3.5)) + 1))
        reports = []
        for i in range(count):
            offset = 0 if i == 0 else rng.uniform(0, age_days)   # first report is the oldest
            received = now - timedelta(days=age_days - offset)
            reports.append({
                "id": uuid.uuid4().hex,
                "lat": round(lat + rng.uniform(-JITTER_DEG, JITTER_DEG), 6),
                "lng": round(lng + rng.uniform(-JITTER_DEG, JITTER_DEG), 6),
                "accuracy": float(rng.choice([6, 9, 14, 22, 35])),
                "capturedAt": core.to_iso(received),
                "receivedAt": core.to_iso(received),
                "imageKey": None,
                "seed": True,
            })
        spots.append({"age": age_days, "reports": reports})
    assign_people(spots, random.Random("kooda-people-%d" % seed))
    assign_ai_checks(spots, random.Random("kooda-ai-%d" % seed))
    return [r for spot in spots for r in spot["reports"]]


def assign_people(spots, rng):
    """Give every demo report a category and a random anonymous device id (the
    same kind the citizen page makes). Uses its own random stream, so the places
    and times above stay exactly as they were. Each spot gets a role from simple
    rules on its age and report count, so the same seed gives the same demo data
    and the map shows the whole range of the priority score:

      chronic         old, many reports, 4 to 5 different reporters (up to 5 spots);
                      the 2 oldest of them are burning, so they reach Urgent
      fresh burning   new, few reports, all burning, 1 to 2 reporters (up to 4 spots)
      mixed           an older spot where only 1 of the reports says burning
      everything else dump, 1 to 3 reporters; the old single-report ones stay Low
    """
    count = len(spots)

    def age(i):
        return spots[i]["age"]

    def size(i):
        return len(spots[i]["reports"])

    role = {}      # spot number -> its role; spots not listed are plain dumps

    chronic = sorted((i for i in range(count) if age(i) >= 16 and size(i) >= 5),
                     key=lambda i: -size(i))[:5]
    for i in chronic:
        role[i] = "chronic"
    for i in sorted(chronic, key=lambda i: -age(i))[:2]:
        role[i] = "chronic burning"
    for i in sorted((i for i in range(count) if i not in role and age(i) <= 2.5 and size(i) <= 4),
                    key=lambda i: -size(i))[:4]:
        role[i] = "fresh burning"
    for i in range(count):
        if i not in role and age(i) >= 4 and size(i) >= 3:
            role[i] = "mixed"
            break

    for i, spot in enumerate(spots):
        kind = role.get(i)
        if kind in ("chronic", "chronic burning"):
            wanted = (4, 5)
        elif kind == "fresh burning":
            wanted = (1, 2)
        else:
            wanted = (1, 2, 3)
        reporters = min(size(i), rng.choice(wanted))
        devices = [str(uuid.UUID(int=rng.getrandbits(128), version=4)) for _ in range(reporters)]
        for n, report in enumerate(spot["reports"]):
            # The first reports come from different people, the rest from people already there.
            report["deviceId"] = devices[n] if n < reporters else rng.choice(devices)
            report["category"] = "burning" if kind in ("chronic burning", "fresh burning") else "dump"
        if kind == "mixed":
            spot["reports"][0]["category"] = "burning"


DEMO_REASONS = [
    "Mixed household waste piled beside the road.",
    "A large heap of bagged waste next to a wall.",
    "Scattered plastic and paper along a drain.",
    "Construction rubble mixed with waste.",
    "Smoke rising from a burning waste pile.",
]


def assign_ai_checks(spots, rng):
    """Give every demo report a made-up aiCheck, in the same shape the real check stores.
    Uses its own random stream, so places, times and people stay exactly as they were.
    Burning reports are mostly verified, so the Urgent spots keep their burning points.
    Nothing here comes from a real photo: "model" is "demo"."""
    reports = [r for spot in spots for r in spot["reports"]]
    faces = set(rng.sample(range(len(reports)), 2))
    for n, report in enumerate(reports):
        category = report["category"]
        roll = rng.random()
        if category == "burning":
            status = "verified" if roll < 0.6 else "unverified" if roll < 0.9 else "unclear"
        else:
            status = ("verified" if roll < 0.5 else "unverified" if roll < 0.75
                      else "unclear" if roll < 0.9 else "unavailable")
        if status == "unavailable":
            check = core.unavailable_ai_check(category)
        else:
            if status == "verified":
                waste, fire = rng.uniform(76, 98), rng.uniform(81, 97)
            elif status == "unverified":
                waste, fire = rng.uniform(52, 74), rng.uniform(50, 72)
            else:
                waste, fire = 0.0, 0.0
            labels = []
            if category == "burning":
                if status == "verified":
                    labels = [{"Name": "Fire", "Confidence": fire}, {"Name": "Smoke", "Confidence": rng.uniform(50, 60)}]
                elif status == "unverified":
                    labels = [{"Name": "Garbage", "Confidence": waste}, {"Name": "Smoke", "Confidence": rng.uniform(50, 60)}]
            elif waste:
                labels = [{"Name": "Garbage", "Confidence": waste}]
            check = core.evaluate_ai_check(category, labels, [], [])
            if n in faces:
                check["facesVisible"] = 1
            if status == "verified" and rng.random() < 0.4:
                check["severity"] = rng.randint(2, 4)
                check["reason"] = rng.choice(DEMO_REASONS)
        check["model"] = "demo"
        check["checkedAt"] = report["receivedAt"]
        report["aiCheck"] = check


def to_decimal(value):
    """Floats become Decimals at any depth: DynamoDB rejects floats, and aiCheck is nested."""
    if isinstance(value, dict):
        return {k: to_decimal(v) for k, v in value.items()}
    if isinstance(value, list):
        return [to_decimal(v) for v in value]
    return Decimal(str(value)) if isinstance(value, float) else value


def save_local(reports, clear=False):
    data_dir = os.path.join(ROOT, "dev", "data")
    path = os.path.join(data_dir, "reports.json")
    old = []
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as fh:
            old = json.load(fh)
    real = [r for r in old if not r.get("seed")]          # demo data is replaced, real reports stay
    added = [] if clear else reports
    if old or added:
        os.makedirs(os.path.join(data_dir, "images"), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(real + added, fh)
        os.replace(tmp, path)
    print("Removed %d demo reports, added %d (kept %d real reports)"
          % (len(old) - len(real), len(added), len(real)))


def save_dynamo(reports, table_name, clear=False):
    import boto3
    table = boto3.resource("dynamodb").Table(table_name)

    # Find the old demo items. A scan, because only the "seed" flag tells them from real reports.
    demo_ids, others = [], 0
    scan = {"ProjectionExpression": "#i, #s", "ExpressionAttributeNames": {"#i": "id", "#s": "seed"}}
    while True:
        page = table.scan(**scan)
        for item in page.get("Items", []):
            if item.get("seed"):
                demo_ids.append(item["id"])
            else:
                others += 1
        if not page.get("LastEvaluatedKey"):
            break
        scan["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    # New batch first, then delete the old one: a failed write never leaves the table without demo data.
    added = [] if clear else reports
    with table.batch_writer() as batch:
        for r in added:
            item = {k: to_decimal(v) for k, v in r.items() if v is not None}
            batch.put_item(Item=item)
    with table.batch_writer() as batch:
        for demo_id in demo_ids:
            batch.delete_item(Key={"id": demo_id})
    print("Removed %d demo items, added %d (left %d other items untouched)"
          % (len(demo_ids), len(added), others))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--local", action="store_true")
    target.add_argument("--table")
    parser.add_argument("--seed", type=int, default=7, help="random seed (same number = same demo data)")
    parser.add_argument("--clear", action="store_true",
                        help="remove the demo reports only and add none (works with --local and --table NAME)")
    args = parser.parse_args()

    demo = [] if args.clear else make_reports(args.seed, core.utcnow())
    if args.local:
        save_local(demo, clear=args.clear)
    else:
        save_dynamo(demo, args.table, clear=args.clear)
