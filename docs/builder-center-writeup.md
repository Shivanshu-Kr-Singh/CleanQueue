# CleanQueue: showing municipal teams where the garbage is and how long it has been there

Citizens photograph a garbage dump and CleanQueue records the photo, GPS location and time. Municipal officers see the dumps on a map of Delhi with ward boundaries, days open and a priority score, so they can pick where crews go first. Report waste. Rank the worst. Clean it first. I built it for the WeMakeDevs x AWS Environmental Hacks hackathon (Bharat Builds Tour), Track 03: Waste and Energy.

I chose what to build; Kiro, an AI coding assistant, wrote and deployed the code.

## The problem

A crew can only visit so many places a day. Choosing needs three facts: where a dump is, how long it has been there, and how many people reported it.

## What I built

On the citizen page, a person takes a photo, checks a draggable pin on a small map, says whether it is a dump or waste being burned, and presses send; the page shrinks the photo first.

The officer page asks for a passcode, then shows a Leaflet map: a heatmap with presets, a dot per hotspot coloured by days open (dashed ring if burning), a "Clean first" list of the top 10 spots, and a popup with the ward, priority, category, time open and up to three photos. "Colour wards by" shades wards by reports, hotspots, longest open or highest priority.

Reports within 50 metres join a hotspot. "Open for" runs on the server clock, so a wrong phone clock cannot distort it.

The live site holds made-up demo reports and clear events around well-known parts of Delhi, with no photos and a "Demo data, not a real report" popup note.

## Deciding what to clean first

Each hotspot gets a 0 to 100 score from six factors: days open, independent reporters, a recent report, burning waste, a photo and whether it came back after being cleared. Amazon Rekognition checks each photo and can only lower the photo and burning points. The popup lists every factor under "Why this rank". A phone counts once, but someone can reset their browser and count again, so the score guides and does not decide.

## Closing the loop
An officer presses **Mark as cleared**, adds a note and an optional after photo, and the spot turns green with its days to clear. Undo is a void event, so nothing is deleted. A new report at the same place opens a chronic spot with extra priority. The pin stays within 500 m of the phone's GPS fix, and a hand-placed pin is flagged to officers.
## The stack

Everything is defined in `template.yaml` and deployed to ap-south-1 as the stack `kooda-watch` with AWS SAM, which is on the hackathon's list of AWS open source tools.

![CleanQueue architecture: citizen report path and officer view path](architecture.png)

- **CloudFront** gives the pages and the API one HTTPS address, which phones need for GPS and which avoids CORS.
- **S3** holds the static site in a private bucket, read through Origin Access Control.
- **API Gateway (HTTP API)** fronts four routes, including clear and unclear, throttled to 10 requests per second with a burst of 20.
- **Lambda** runs one Python 3.12 function with no third-party packages. It validates reports, checks the passcode, groups them into hotspots, scores them and signs photo links.
- **Rekognition** checks each photo for waste, fire and faces. If it fails, the report is still saved.
- **DynamoDB** keeps one item per report, clear or void, with on-demand billing.
- **A second private, encrypted S3 bucket** keeps photos and after photos, shown through signed links that expire after one hour.

## What fought back

**No current ward map.** I wanted today's 250 MCD wards, but the source site was down, so the app uses a 2017 delimitation file of 290 areas and the legend says so. Swapping in the right file is enough.

**A bug that local tests could not see.** Only the first end-to-end test on AWS found signed photo links returning HTTP 400, because they pointed at the global S3 host. Virtual-hosted addressing fixed it (commit 772a195).

**Rekognition verified only 1 of 5 burning photos.** In my 18-photo test, only one open-fire photo got a Fire label at 80 or more. So the check is soft: an unverified report counts for less instead of being rejected.
**A heatmap measures who reports, not where the waste is.** A ward with no reports is not necessarily clean, so those wards stay uncoloured.

## Limits today

There is one shared officer passcode, with no per-user login or ward-level permissions. Anyone can submit a report, and a pin is self-declared; clears carry no officer identity; the API is throttled and Rekognition only guesses whether a photo shows garbage. Faces are counted but not blurred. Leaflet loads from a CDN (unpkg) without an integrity check.

## What's next

- Officer login with Amazon Cognito, with ward-level access.
- Blurring of faces and number plates.
- Richer score inputs: nearby schools, hospitals and drains, and air quality.
- Swapping in the current 250-ward map.

## Links

- Citizen page: https://d228kuwrdksj0k.cloudfront.net
- Officer page: https://d228kuwrdksj0k.cloudfront.net/officer.html (the passcode is provided with the submission)
- Code: https://github.com/Shivanshu-Kr-Singh/CleanQueue
- Demo video: TODO(user): add the link
- This post on AWS Builder Center: TODO(user): add the URL
