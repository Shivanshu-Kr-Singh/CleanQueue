# CleanQueue: showing municipal teams where the garbage is and how long it has been there

Citizens photograph a garbage dump and CleanQueue records the photo, GPS location and time. Municipal officers see the dumps on a map of Delhi with ward boundaries, days open and a priority score, so they can pick where crews go first. Report waste. Rank the worst. Clean it first. I built it for the WeMakeDevs x AWS Environmental Hacks hackathon (Bharat Builds Tour), Track 03: Waste and Energy.

I chose the idea and what to build; Kiro, an AI coding assistant, wrote and deployed the code.

## The problem

A crew can only visit so many places a day. Choosing needs three facts: where a dump is, how long it has been there, and whether it was reported once or many times.

## What I built

On the citizen page, a person takes a photo, checks a draggable pin on a map, says whether it is a dump or waste being burned, and presses send.

The officer page asks for a passcode, then shows a Leaflet map: a heatmap, ward colours, a dot per hotspot coloured by days open, a "Clean first" list of the top 10 spots, and a popup with the ward, priority, category, time open and photos.

Reports within 50 metres of a hotspot's centre join it. "Open for" is the time since its first report, on the server clock, so a wrong phone clock cannot distort it.

The live site holds made-up demo reports and clears, with no photos and a "Demo data, not a real report" popup note.

**Closing the loop.** An officer presses **Mark as cleared**, with an optional note and after photo. Rekognition checks the photo as clear, still waste or unclear, but never blocks the clear. The hotspot keeps its days to clear, a stats strip shows the median, and Undo reverses a slip. A later report at the same place opens a new chronic-spot hotspot with extra priority.

## Deciding what to clean first

Counts are not a work list, so each hotspot gets a 0 to 100 score from six factors: days open, independent reporters, a recent report, burning waste, a photo and whether it came back after being cleared. Amazon Rekognition checks each photo and can only lower the photo and burning points. The popup lists every factor under "Why this rank". A phone counts once, but someone can reset their browser and count again, so the score guides and does not decide.

## The stack

Everything is defined in `template.yaml` and deployed to ap-south-1 as the stack `kooda-watch` with AWS SAM, one of the hackathon's AWS open source tools.

![CleanQueue architecture: citizen report path and officer view path](architecture.png)

- **CloudFront** gives the pages and the API one HTTPS address, which phones need for GPS and which avoids CORS.
- **S3** holds the static site in a private bucket, read by CloudFront through Origin Access Control.
- **API Gateway (HTTP API)** fronts four routes, throttled to 10 requests per second with a burst of 20.
- **Lambda** runs one Python 3.12 function with no third-party packages. It validates reports, checks the passcode, groups them into hotspots, scores them and signs photo links.
- **Rekognition** checks each photo for waste, fire and faces. If it fails, the report is still saved.
- **DynamoDB** keeps one item per report or clear event, with on-demand billing.
- **A second private, encrypted S3 bucket** keeps photos and after photos, shown through signed links valid for one hour.

## What fought back

**No current ward map.** I wanted today's 250 MCD wards, but the source site was down, so the app launched with a 2017 delimitation file of 290 areas, one of them unnamed. The legend says "Ward boundaries: 2017 delimitation (demo)".

**A bug that local tests could not see.** My local tests used an in-memory store instead of S3, so only the first end-to-end test on AWS found signed photo links returning HTTP 400: they pointed at the global S3 host. Virtual-hosted addressing fixed it (commit 772a195).

**Rekognition verified only 1 of 5 burning photos.** In my 18-photo test, only one open-fire photo got a Fire label at 80 or more; the others came back as garbage or landfill, with Smoke near 52. So the check is soft: burning is verified at a fire label of 80 or more, otherwise unverified, and an unverified report counts for less instead of being rejected.
**A heatmap measures who reports, not where the waste is.** A ward with no reports is not necessarily clean, so those wards stay uncoloured.

## Limits today

There is one shared officer passcode, with no per-user login or ward-level permissions. Anyone can submit a report and place the pin; the API is throttled and Rekognition only guesses whether a photo shows garbage. Faces are counted but not blurred. Leaflet loads from a CDN (unpkg) without an integrity check.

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
