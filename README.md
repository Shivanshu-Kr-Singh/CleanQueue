# CleanQueue

**Report waste. Rank the worst. Clean it first.**

CleanQueue turns citizen photos of garbage dumps and burning waste into a ranked queue of what municipal crews should clean first. Citizens photograph a garbage dump, and the app records the photo, the GPS location and the time. Municipal officers see where the dumps are on a heatmap, with Delhi ward boundaries, how long each spot has been open and a priority score, so they can decide where crews go first.

Built for the WeMakeDevs x AWS **Environmental Hacks** hackathon (Bharat Builds Tour), Track 03: Waste and Energy. Built with [AWS SAM](https://github.com/aws/aws-sam-cli): the whole AWS stack is defined in `template.yaml`.

## Live demo

- Citizen page: https://d228kuwrdksj0k.cloudfront.net
- Officer page: https://d228kuwrdksj0k.cloudfront.net/officer.html

The officer page asks for a passcode. For the hackathon judges it is `KUxfLCx2nM1rLTa1pvIN`. This is a demo deployment with made-up reports, and the passcode may be changed after judging.

The live site is loaded with **132 demo reports**: made-up points around well-known parts of Delhi, not real dump sites. They have no photos, and their popups say "Demo data, not a real report". Their AI photo check results (and face counts) are made up too, to show what the officer page displays. Anything sent through the citizen page is stored for real (photo, GPS position, time, what was seen, a random browser ID and the AI check result), and the photo is sent to Amazon Rekognition for the check, so please keep people's faces and number plates out of the frame.

## What it does

**Citizen page (`/`)**: take a photo, share GPS, say what you saw (**Garbage dump** or **Waste being burned**, required), send. Choosing burning shows a safety note: stay at a safe distance. The photo is shrunk on the phone (longest side about 1280 px) before it is uploaded. The server records the time the report arrives, checks the photo with AI (see [AI photo check](#ai-photo-check)) and tells the citizen the result in plain words. The page also sends a random ID kept in that browser, so repeat reports from one phone count once (see [Category and device ID](#category-and-device-id-privacy)).

**Officer page (`/officer.html`)**, behind a passcode:
- **Clean first** panel: the top 10 hotspots by priority, as a list of buttons that work with the keyboard. Each row shows the rank, the ward, the priority number with its band written out, a "Burning" or "Dump" label, days open and reporters. Press a row to fly to the spot and open its popup. The panel can be collapsed, and it starts closed on phones so it does not cover the map.
- Heatmap of reported spots. **Heat shows** (dropdown) picks what makes a spot hotter: **Priority** (the default) or **Number of reports**.
- Each hotspot is a dot coloured by age: green under 3 days, amber 3 to 14, red from 14 days on. Bigger dots have more reports. A dashed dark ring means waste is being burned there; the dot colour is still the age.
- Click a dot for the ward, what was reported, first report, latest report, number of reports, number of reporters, how long it has been open, its priority with a **Why this rank** table (points per factor), what the AI photo check found in plain words, and up to 3 recent photos. If the check counted a face in any photo, a notice above the photos says so. Clean-first rows carry a short AI line too.
- Delhi ward boundaries as an outline layer. Hover a ward for its name and its totals (reports, hotspots, longest open, highest priority). The ward for each hotspot is worked out in the browser from `frontend/data/wards.geojson`; the server knows nothing about wards.
- **Colour wards by** (dropdown, off by default): fills every ward yellow, orange or red by number of reports, number of hotspots, longest open, or highest priority. The three colours split the wards that have reports into roughly equal thirds, and the legend shows the ranges. Wards with no reports stay uncoloured, which does **not** mean they are clean: people may simply not have reported there.

### How a "hotspot" and "days open" work
- Reports are grouped in time order. A new report joins the nearest existing hotspot if it is within **50 m** of that hotspot's centre; otherwise it starts a new hotspot (`RADIUS_M` in `backend/core.py`).
- **First reported** and **Latest report** are the times of the earliest and latest report there.
- **Open for** counts from the first report **until now**. There is no "cleared" status yet, so a spot stays open until you add one.
- **First to latest** is the gap between the first and last report.
- All times use the **server clock**, not the phone's, so a wrong phone clock can't distort the numbers. The phone's time is stored with the report but is never used in them.

### How priority is calculated
Every hotspot gets a score from 0 to 100. It is a plain sum of five factors, so every rank can be explained: the popup's **Why this rank** table lists each factor with its points, and they add up to the score.

| Factor | Max points | Rule |
|---|---|---|
| Open for | 40 | Days since the first report. 30 days or more earns all 40. |
| Independent reporters | 25 | 0 for one reporter, then 8, 17 and 25 for 2, 3 and 4 or more. |
| Still being reported | 10 | The latest report is no more than 48 hours old. |
| Waste being burned | 15 | Any report in the hotspot says burning. |
| Photo attached | 10 | At least one report has a photo. |

Bands: **Urgent** 70 and up, **High** 50 to 69, **Medium** 30 to 49, **Low** under 30. Hotspots are listed by score, and by days open when scores tie.

- **Reporters:** a device counts once, so five reports from one phone are one reporter. A report with no device ID (every report made before this feature) counts as its own reporter. Reports without a category count as a dump.
- **Where to tune it:** `SCORE_WEIGHTS`, `AGE_FULL_DAYS`, `REPORTERS_FULL_EXTRA`, `ACTIVE_WINDOW_HOURS` and `PRIORITY_BANDS` at the top of `backend/core.py`. Keep the five weights adding up to 100: `backend/core.py` stops with an error when it loads if they do not. Locally, restart `dev/server.py`; on AWS, run `sam build && sam deploy`. Change only the minimum points of the bands and keep the four names, because the officer page colours each band by its name. The numbers in the officer legend are read from the API, so they follow the change.
- **AI photo check:** it can only lower the "Photo attached" and "Waste being burned" points, never raise them. See [AI photo check](#ai-photo-check) for the exact shares.
- **Demo data:** demo reports have no photos, so no demo hotspot can score above 90. Demo ages are set relative to the moment the seeder runs and then keep growing in real time, so run the seeder again shortly before a demo.

The score is a guide for people, not a verdict (see the limits below).

### Category and device ID (privacy)
The citizen page asks what the person saw: a garbage dump or waste being burned. A request with any other category is rejected with a 400, and a report with no category counts as a dump.

To stop one person from inflating the reporter count, the page makes a random ID the first time it opens and keeps it in that browser's local storage. It is sent with each report so repeat reports from one browser count once.
- **Stored with a report:** the category and the random ID. The ID is random characters, and the server ignores a value that is not 8 to 64 letters, digits or hyphens.
- **Not asked for or stored:** a name, a phone number or an account.
- **Never returned:** `GET /api/hotspots` gives only the number of reporters, never an ID.
- Clearing site data gives a new ID, so the count is a signal, not proof. If the browser blocks storage, the ID lasts for that page visit only.

### AI photo check
When a report arrives with a photo, the Lambda function sends the photo to [Amazon Rekognition](https://aws.amazon.com/rekognition/) in `ap-south-1` (three calls in parallel: `DetectLabels`, `DetectModerationLabels`, `DetectFaces`) and stores a short result with the report. The check is **soft**: it never blocks a normal report, it only changes how much the photo is worth.

| Result | Waste dump (category) | Waste being burned (category) |
|---|---|---|
| **verified** | A waste label at 75% or more | A fire label at 80% or more |
| **unverified** | A waste label from 50% to 74% | A fire or waste label from 50% (smoke counts only together with a waste label) |
| **unclear** | Nothing at 50% | Nothing at 50% |
| **unavailable** | The check could not run (timeout, missing permission, bad response) | Same |

- **Labels used:** waste is Garbage, Trash, Landfill, Litter, Rubbish, Waste, Junkyard or Rubble. Fire is Fire, Flame or Bonfire. Smoke is Smoke or Smog. All are lists at the top of `backend/core.py`.
- **What the citizen sees:** "Thanks, your report is on the map." for verified. For unverified and unclear, a message that the waste (for a burning report, the fire) was not clearly confirmed and the report counts for less until someone else reports the spot. For unavailable, the usual thank-you.
- **Effect on priority:** with a photo, **verified** and **unavailable** keep all the "Photo attached" and "Waste being burned" points, **unverified** keeps 70% and 65%, **unclear** keeps 30% and 25% (`AI_EVIDENCE_FACTOR` and `AI_BURNING_FACTOR` in `backend/core.py`). The "Why this rank" table says in words what the AI saw: for example "Photo attached, AI confirms waste" (waste label at 75% or more), "Photo attached, AI sees fire or smoke" (a burning photo verified by a fire label), "Photo attached, AI could not fully confirm", "Photo attached, AI does not see waste or fire", "Burning reported, AI sees fire or smoke", "Burning reported, AI sees waste but no fire" and "Burning reported, not confirmed in the photo". The popup and the Clean-first rows use the same words and show the percentage that decided the result, never a 0%.
- **Refused photos:** if Rekognition scores a photo 80% or more as **Explicit** or **Violence**, the API answers 422, the citizen sees "This photo cannot be accepted. Please photograph the waste only." and nothing is stored. A score of 79 or less on any moderation label is not refused.
- **Faces:** a face counts if Rekognition is at least 90% sure and its box is at least 3% of the image width. Only the count is stored, never face boxes or the raw response. Faces are **not blurred yet**; the officer page shows a notice instead.
- **If the check fails:** a timeout, an AccessDenied error or a bad response saves the report anyway with status `unavailable`, and the failure is logged by error class only. A moderation call that fails also gives `unavailable`, because the photo cannot be vouched for.
- **Optional severity score (off by default):** deploy with `AiSeverity=on` and the function also asks Amazon Bedrock (`global.amazon.nova-2-lite-v1:0`, set by `AI_SEVERITY_MODEL`) for a pile size from 1 to 5. The officer page shows it as "experimental". This adds a Bedrock permission to the function's role. The model is reached through a **global** inference profile, so the photo can be processed in an AWS Region outside India; keep it off if that matters. Nothing in the live setup depends on it.
- **Limits of the numbers:** the thresholds are first guesses from 18 openly licensed photos, not a measured accuracy. Rekognition verified only 1 of the 5 burning photos (a Fire label at 80% or more); the other four were unverified, so most burning reports will count for less until someone else reports the spot. Rekognition labels such as Garbage can appear on tidy scenes and miss unusual waste. Re-tune them on real reports.
- **Try it without AWS:** `KOODA_FAKE_AI=verified|unverified|unclear|unavailable|reject python3 dev/server.py` makes the local server return that result for every report.

## Architecture

Everything runs in one AWS SAM stack named `kooda-watch` in `ap-south-1`. Two flows share it: the citizen report path (R1 to R5) and the officer view path (O1 to O4). The diagram shows only what is deployed, plus the two outside sources the officer's browser loads from. Amazon Bedrock is not in the diagram because it is off unless you deploy with `AiSeverity=on`.

```mermaid
flowchart LR
    subgraph CITIZEN["Citizen report path"]
        phone["Citizen phone browser"]
    end

    subgraph OFFICER["Officer view path"]
        browser["Officer browser"]
        extlib["Outside AWS - Leaflet from unpkg and OpenStreetMap map tiles"]
    end

    subgraph STACK["AWS SAM stack kooda-watch in ap-south-1"]
        cf["Amazon CloudFront with one HTTPS address"]
        site["Amazon S3 site bucket - private - pages and ward map file"]
        gw["Amazon API Gateway HTTP API - 10 requests per second with burst of 20"]
        fn["AWS Lambda - one Python 3.12 function that checks the passcode and stamps the server time and signs photo links"]
        db["Amazon DynamoDB reports table"]
        rek["Amazon Rekognition - checks the photo for waste and fire and faces"]
        img["Amazon S3 images bucket - private and encrypted - photos"]
    end

    phone -->|"R1 photo and GPS position and time"| cf
    browser -->|"O1 passcode in x-officer-key header"| cf
    cf -->|"page files"| site
    cf -->|"R2 and O2 api paths"| gw
    gw --> fn
    fn -->|"R4 save photo"| img
    fn -->|"R5 save report with server time"| db
    db -->|"O3 read all reports"| fn
    browser -->|"O4 photos by signed link"| img
    browser -.->|"loads map library and tiles"| extlib
    fn -->|"R3 check photo"| rek

    linkStyle 0,5,6,10 stroke:#1d4ed8,stroke-width:3px
    linkStyle 1,7,8 stroke:#b45309,stroke-width:3px

    classDef person fill:#f1f5f9,stroke:#475569,color:#0f172a
    classDef service fill:#ffffff,stroke:#1e293b,color:#0f172a
    class phone,browser,extlib person
    class cf,site,gw,fn,db,img,rek service
```

A standalone version of the same diagram, with the same step labels, for slides and posts (PNG copy: [`docs/architecture.png`](docs/architecture.png)):

![Architecture diagram. The citizen's phone sends a photo, GPS position and time through CloudFront and API Gateway to one Lambda function, which sends the photo to Amazon Rekognition for a check, saves it in a private S3 images bucket and saves the report in a DynamoDB table. The officer's browser sends a passcode through the same route, the function reads the reports from DynamoDB and returns hotspots with signed photo links, and the browser loads the photos straight from the images bucket. CloudFront also serves the pages and the ward map file from a private S3 site bucket.](docs/architecture.svg)

**Citizen report path (blue)**
- **R1** The phone loads the page, then posts the photo, GPS position and phone time to `/api/reports` as JSON.
- **R2** CloudFront forwards `/api/*` to API Gateway, which passes the request to the Lambda function.
- **R3** Lambda checks the request (coordinates in range, a valid category, a JPEG of at most 2 MiB), then sends the photo to Rekognition. A refused photo ends here with a 422 and nothing is stored.
- **R4** Lambda saves the photo to the images bucket.
- **R5** Lambda then saves the report in DynamoDB, stamped with the server clock, with the AI check result. The photo goes first, so a report never points at a missing photo.

**Officer view path (orange)**
- **O1** The browser loads the officer page and the ward file, then calls `GET /api/hotspots` with the passcode in the `x-officer-key` header.
- **O2** Same route as R2. Lambda compares the passcode in constant time and answers 401 if it is wrong.
- **O3** Lambda reads all reports from DynamoDB, groups them into hotspots, scores each one and signs a link for each of the latest 3 photos in a hotspot.
- **O4** The browser draws the map and loads the photos straight from the images bucket with those links, which expire after 1 hour.

### Components

| Component | What it does here | Why it was chosen |
|---|---|---|
| Amazon CloudFront | One HTTPS address for the whole app. Serves the pages and ward file from the site bucket and forwards `/api/*` to API Gateway with caching off. | Phones only share GPS on HTTPS pages. One address for pages and API means no CORS setup, and the site bucket can stay private. |
| Amazon S3, site bucket | Holds the static files: both pages, JavaScript, CSS and `wards.geojson`. Public access is blocked; only this CloudFront distribution can read it, through Origin Access Control. | Static hosting with no server to run and nothing public. |
| Amazon API Gateway (HTTP API) | Two routes: `POST /api/reports` and `GET /api/hotspots`. Throttled to 10 requests per second, burst of 20. | A managed front door for Lambda. The HTTP API type is the lighter, lower-cost one, and the throttle is a basic limit on floods. |
| AWS Lambda | One Python 3.12 function with no third-party packages (boto3 comes with the runtime). Validates reports, runs the photo check, saves reports, checks the officer passcode, groups reports into hotspots, scores them, signs photo links. | Small, bursty traffic, so there is no server to run or pay for while idle. `backend/core.py` has no AWS imports, so the logic runs and tests anywhere. |
| Amazon Rekognition | Looks at each uploaded photo for waste, fire and smoke labels, inappropriate content and faces (three calls, a few seconds at most). | A ready-made image model, so there is nothing to train or host and it is billed per image. Soft gating means an outage never stops a report. |
| Amazon DynamoDB | One table, one item per report: position, accuracy, phone time, server time, photo key, category, anonymous browser ID, AI check result. On-demand billing, point-in-time recovery on. | Simple writes, no capacity to plan, pay per request. The officer view reads the whole table with a scan, which is fine at this size (see limits). |
| Amazon S3, images bucket | Stores the photos. Private, encrypted (AES-256). Officers see photos through signed links valid for 1 hour. | Photos do not belong in DynamoDB items, and signed links avoid making any photo public. |
| AWS SAM (CloudFormation) | `template.yaml` defines all of the above. `sam build` and `sam deploy` create the `kooda-watch` stack. | One file describes the whole system, so it can be redeployed from scratch in another account or region. |
| Leaflet and OpenStreetMap tiles (outside AWS) | The officer's browser loads Leaflet and the heatmap plugin from unpkg and map tiles from OpenStreetMap. | A map with no API key and no map bill. The trade-off is in the limits below. |

## Run it on your computer (no AWS)

Needs Python 3.9+ only.

```bash
python3 dev/seed.py --local          # optional: DEMO reports so the map isn't empty; replaces any earlier demo reports
python3 dev/server.py                # http://localhost:8000 (KOODA_FAKE_AI=verified|unverified|unclear|unavailable|reject picks the fake AI result; default unavailable)
python3 dev/seed.py --local --clear  # optional: remove the demo reports again, add none
```

- Citizen: http://localhost:8000/
- Officer: http://localhost:8000/officer.html (passcode `local-officer-key`, or set `OFFICER_KEY=...`)

The officer page loads the map library from the internet (unpkg), so it needs a connection.
Phones need HTTPS to share GPS, so test the citizen page on the same computer, or deploy (below).
Demo reports are labelled "Demo data" in the popup and are made-up points, not real dump sites.
The seeder only ever replaces or removes reports flagged `"seed": true`; reports sent through the citizen page are kept. It prints how many demo reports it removed and added.

## Deploy it yourself (AWS SAM)

Needs the AWS CLI (logged in) and [AWS SAM CLI](https://github.com/aws/aws-sam-cli). The live site above was deployed this way in `ap-south-1` as the stack `kooda-watch`.

The AWS stack is called `kooda-watch` because that was the project's first name. Any stack name works, and all commands here use `kooda-watch`.

```bash
sam build
sam deploy --guided                  # stack name kooda-watch, region ap-south-1, then OfficerKey: a passcode of 12+ characters
```

The photo check works with no extra setup (the function's role gets the three Rekognition permissions). To also turn on the optional Bedrock severity score, add `AiSeverity=on` to the parameters (see [AI photo check](#ai-photo-check) first).

To skip the prompts (this puts the passcode in your shell history, so use it only if that is fine for you):

```bash
sam deploy --stack-name kooda-watch --region ap-south-1 \
  --capabilities CAPABILITY_IAM --resolve-s3 \
  --parameter-overrides OfficerKey=<your-passcode>
```

Note the outputs `SiteUrl`, `SiteBucketName`, `DistributionId`, `ReportsTableName`. SAM prints them at the end of the deploy; you can also run `aws cloudformation describe-stacks --stack-name kooda-watch --region ap-south-1 --query "Stacks[0].Outputs"`. Then upload the website:

```bash
aws s3 sync frontend s3://<SiteBucketName> --delete
aws cloudfront create-invalidation --distribution-id <DistributionId> --paths "/*"
```

Citizen page is `SiteUrl`; officer page is `SiteUrl/officer.html`. Optional demo data:

```bash
python3 dev/seed.py --table <ReportsTableName>    # needs: pip install boto3
```

With the default random seed it writes 132 demo reports (34 made-up spots, flagged `"seed": true`, no photos), with a mix of dump and burning reports and random device IDs so every priority band shows up. Each run replaces the earlier demo reports (only items flagged `"seed": true`; real reports are never touched), so running it again does not pile up duplicates. To remove the demo reports without adding new ones:

```bash
python3 dev/seed.py --table <ReportsTableName> --clear
```

## Ward boundaries

The map loads `frontend/data/wards.geojson`. Without it everything else works, and the page shows a notice.

**What is in the repo right now:** a 290-feature file with the **old 2017 delimitation**: 272 numbered MCD wards (1 to 272), 9 NDMC charges, 8 Cantonment boards and one polygon with no name or number, which the map shows as an unnamed area. It is here to demonstrate the feature, **not** as the official current boundaries: ward numbers and names will not match today's 250 MCD wards. The map legend says so ("Ward boundaries: 2017 delimitation (demo)"). The code does not depend on the ward count, so swapping in the 250-ward file is just replacing the file (keep the `Ward_No` / `Ward_Name` fields, or any similarly named ones) and updating `WARD_SOURCE_NOTE` in `frontend/js/officer.js`. Then upload the website again (the two commands above). Source and licence of the current file: see [Data credits](#data-credits).

For the **current** MCD boundaries (250 wards, 2022 delimitation), where I'd look:
- **OpenCity**: a DataMeet thread (May 2023) says it hosts the 2022 delimitation ward and zone maps, sourced from Delhi's GSDL. I couldn't open it from where I built this, so I haven't confirmed the format or licence.
- The official delimitation order and ward descriptions are PDFs on sec.delhi.gov.in. Those are not map data.
- **Avoid** the Hindustan Times Labs shapefiles for this: they are the **2017** delimitation (272 wards), whose ward numbers and names no longer match.

If you get a shapefile or the file isn't plain lat/lng, convert it to GeoJSON in WGS84 (EPSG:4326) with QGIS or [mapshaper.org](https://mapshaper.org) (also use it to simplify a heavy file). Then check it:

```bash
python3 dev/check_wards.py frontend/data/wards.geojson
```

It reports the ward count (should be 250), whether coordinates fall inside Delhi, file size, and the property fields. Ward names are picked up from fields like `Ward_Name` / `Ward_No`.

## Limitations and honest notes

- **One shared officer passcode**, stored as a Lambda environment variable. There is no per-user login and no ward-level permission. Fine for a demo; use Cognito for real use.
- **Anyone can submit a report.** The only guards are API throttling (10 requests per second, burst of 20), a 2 MiB photo limit and a check that the file is a JPEG. The AI photo check lowers the score of photos that do not look like waste, but it is a guess, not proof, and an unavailable check counts as full points.
- **No face or number plate blurring.** The AI check counts faces and the officer page warns when it sees one, but nothing is blurred. The citizen page asks people to keep faces and plates out of the frame.
- **Reports show where people report, not where the waste is.** An uncoloured ward is not necessarily a clean one.
- **The reporter count relies on an anonymous browser ID that can be reset.** There is no login and the report endpoint stays open, so someone can clear their browser data and count as a new reporter. The reporter factor is capped at 25 points, which limits the effect, but the score is a guide for people, not a verdict.
- **No "cleared" status yet**, so a spot stays open and its "Open for" clock keeps running.
- **Old ward map.** The bundled boundaries are the 2017 delimitation, not today's 250 wards (see above).
- **Demo data on the live site.** 132 reports are made up, and their popups say so.
- **Leaflet and the heatmap plugin load from unpkg without integrity hashes.** A compromised CDN file could run in the officer's browser.
- Officer data is read with a full DynamoDB scan and grouped on each request. Fine at demo scale; for far more reports, group at write time.

## Next steps

- A "mark as cleared" button, so days open stops counting.
- Officer login with Amazon Cognito, with ward-level access.
- Blurring of faces and number plates, using the face count the AI check already stores.
- Richer score inputs: nearby schools, hospitals and drains, and air quality on bad days.
- Swap in the current 250-ward map.

## Data credits

- **Ward boundaries** (`frontend/data/wards.geojson`): downloaded from [Bharatlas, "Delhi Ward Map: 290 wards (MCD, NDMC, Cantt)"](https://bharatlas.com/view/wards_delhi). It is the 2017 delimitation, not today's 250 wards. See that page for the original publisher and the licence; treat the file as demo data until you have checked them.
- **Map tiles**: &copy; [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- **Map library**: [Leaflet](https://leafletjs.com) and the Leaflet.heat plugin, loaded from unpkg.
- **Demo reports**: made up by `dev/seed.py`, not real dump sites.

## Screenshots

TODO(user): add 2 or 3 screenshots under `docs/screenshots/` (for example the citizen page on a phone, the officer map with hotspots, and the ward colouring) and link them here.

## Layout
```
frontend/   index.html (citizen), officer.html, js/, css/, data/wards.geojson (2017 boundaries, see above)
backend/    app.py (Lambda), core.py (all the logic, no AWS imports)
template.yaml   SAM / CloudFormation
dev/        server.py (local), seed.py (demo data), check_wards.py
docs/       architecture.svg and .png, builder-center-writeup.md
```
