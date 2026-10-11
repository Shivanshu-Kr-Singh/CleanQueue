# Kooda Watch: showing municipal teams where the garbage is and how long it has been there

TODO(user): this draft is written as "I". Change it to "we" if you built this with a team.

Kooda Watch is a small web app. Citizens photograph a garbage dump, and the app records the photo, the GPS location and the time. Municipal officers see the dumps on a map of Delhi, with ward boundaries and how long each spot has been open, so they can decide where crews go first. *Kooda* means garbage in Hindi. I built it for the WeMakeDevs x AWS Environmental Hacks hackathon (Bharat Builds Tour), Track 03: Waste and Energy.

TODO(user): add a sentence or two on how you used AI coding assistance (which tool, what for, and what you checked yourself).

## The problem

A garbage dump is easy to see and hard to act on. A crew can only visit so many places in a day, so someone has to choose which comes first. That choice needs three facts: where the dump is, how long it has been there, and whether it was reported once or many times. A photo with a GPS position and a time covers all three.

## What I built

On the citizen page, a person takes a photo, shares the location and presses send. The page shrinks the photo first, so the upload stays small on mobile data.

The officer page asks for a passcode, then shows a Leaflet map with OpenStreetMap tiles: a heatmap, one dot per hotspot coloured by days open (green under 3, amber 3 to 14, red from 14), and a popup with the ward, first and latest report, report count, time open and up to three photos. Ward boundaries show names on hover, and a "Colour wards by" option shades wards yellow, orange or red by reports, hotspots or longest open spot.

Reports join a hotspot when they fall within 50 metres of its centre. "Open for" is the time since the first report there, measured with the server clock. There is no "cleared" status yet, so a spot stays open until I add one.

The live site holds 132 demo reports that I generated: made-up points around well-known parts of Delhi, with no photos and a "Demo data, not a real report" note in the popup.

## The stack

Everything is defined in `template.yaml` and deployed to ap-south-1 as the stack `kooda-watch` with AWS SAM, which is on the hackathon's list of AWS open source tools. I describe the whole system once and redeploy it with `sam build` and `sam deploy`.

![Kooda Watch architecture: citizen report path and officer view path](architecture.png)

- **CloudFront** gives the pages and the API one HTTPS address. Phones only share GPS on HTTPS pages, and one address means no CORS setup.
- **S3** holds the static site in a private bucket, read by CloudFront through Origin Access Control.
- **API Gateway (HTTP API)** fronts `POST /api/reports` and `GET /api/hotspots`, throttled to 10 requests per second with a burst of 20.
- **Lambda** runs one Python 3.12 function with no third-party packages. It validates reports, checks the officer passcode with a constant-time compare, groups reports into hotspots and signs photo links.
- **DynamoDB** keeps one item per report, with on-demand billing.
- **A second private, encrypted S3 bucket** keeps the photos. Officers see them through signed links that expire after one hour.

## What fought back

**No current ward map.** I wanted the 250 wards of today's MCD, but the source site was down. The app launched with a 2017 delimitation file instead: 290 areas, made of 272 numbered MCD wards, 9 NDMC areas, 8 Cantonment areas and one polygon with no name. The legend says "Ward boundaries: 2017 delimitation (demo)". The code does not depend on the ward count, so swapping in the right file is enough.

**A bug that local tests could not see.** My local tests used an in-memory store instead of S3. The first real end-to-end test on AWS showed signed photo links returning HTTP 400 on the new ap-south-1 bucket. The links pointed at the global S3 host, which the new bucket rejected. Virtual-hosted addressing fixed it (commit 772a195).

**The phone's clock.** A wrong clock could make a dump look weeks older or newer. Timestamps come from the server when the report arrives, and "days open" uses only those.

**A heatmap measures who reports, not where the waste is.** A ward with no reports is not necessarily clean, so those wards stay uncoloured and the legend says so.

## Limits today

There is one shared officer passcode, with no per-user login or ward-level permissions. Anyone can submit a report; the API is throttled, but nothing checks that a photo shows garbage. Faces and number plates are not blurred. Leaflet loads from a CDN (unpkg) without an integrity check.

## What's next

- A "mark as cleared" button, so days open stops counting.
- Officer login with Amazon Cognito, with ward-level access.
- An AI check that photos really show garbage, plus blurring of faces and number plates.
- Swapping in the current 250-ward map.

## Links

- Citizen page: https://d228kuwrdksj0k.cloudfront.net
- Officer page: https://d228kuwrdksj0k.cloudfront.net/officer.html (the passcode is provided with the submission)
- Code: https://github.com/Shivanshu-Kr-Singh/kooda-watch
- Demo video: TODO(user): add the link
- This post on AWS Builder Center: TODO(user): add the URL
