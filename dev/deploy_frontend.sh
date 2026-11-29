#!/usr/bin/env bash
# Upload frontend/ to the site bucket of the kooda-watch stack.
#  - HTML, CSS and JS get "Cache-Control: no-cache" (browsers revalidate with the ETag).
#  - data/wards.geojson gets "public, max-age=3600".
#  - In a temporary copy, local asset URLs in the HTML get ?v=<content hash>, so a browser
#    can never pair a new page with an old stylesheet or script.
# Needs the AWS CLI logged in. Run from anywhere: dev/deploy_frontend.sh
set -euo pipefail

STACK="${STACK:-kooda-watch}"
REGION="${REGION:-ap-south-1}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP" "$TMP.local" "$TMP.remote"' EXIT

out() {
  aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" --no-cli-pager \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
BUCKET="$(out SiteBucketName)"
DIST="$(out DistributionId)"
SITE_URL="$(out SiteUrl)"
[ -n "$BUCKET" ] && [ -n "$DIST" ] || { echo "Could not read stack outputs for $STACK" >&2; exit 1; }

# Temporary build copy without editor files and the local-only data note.
rsync -a --exclude ".DS_Store" --exclude "data/README.txt" "$ROOT/frontend/" "$TMP/"

# Append ?v=<first 10 hex of sha256> to the local css/js references in each HTML page.
for asset in css/app.css js/geo.js js/officer.js js/citizen.js; do
  [ -f "$TMP/$asset" ] || continue
  hash="$(shasum -a 256 "$TMP/$asset" | cut -c1-10)"
  for page in "$TMP"/*.html; do
    sed -E -i.bak "s#((href|src)=\"$asset)\"#\1?v=$hash\"#" "$page"
  done
done
rm -f "$TMP"/*.html.bak
if grep -E -q "(href|src)=\"(css|js)/[^\"?]*\"" "$TMP"/*.html; then
  echo "A local asset URL was not versioned; not uploading." >&2; exit 1
fi

# cp --recursive overwrites the metadata of existing objects (sync would skip unchanged files).
upload() {  # upload <cache-control> <include pattern> [extra aws args]
  local cc="$1" pattern="$2"; shift 2
  aws s3 cp "$TMP" "s3://$BUCKET/" --recursive --exclude "*" --include "$pattern" \
    --cache-control "$cc" --only-show-errors --no-cli-pager "$@"
}
upload "no-cache" "*.html"
upload "no-cache" "*.css"
upload "no-cache" "*.js"
upload "public, max-age=3600" "data/wards.geojson" --content-type "application/json"

# Remove objects that no longer exist locally.
(cd "$TMP" && find . -type f | sed 's#^\./##' | sort) > "$TMP.local"
aws s3api list-objects-v2 --bucket "$BUCKET" --query 'Contents[].Key' --output text --no-cli-pager \
  | tr '\t' '\n' | grep -v '^None$' | sort > "$TMP.remote" || true
comm -13 "$TMP.local" "$TMP.remote" | while IFS= read -r key; do
  if [ -n "$key" ]; then aws s3 rm "s3://$BUCKET/$key" --only-show-errors --no-cli-pager; fi
done

aws cloudfront create-invalidation --distribution-id "$DIST" --paths "/*" --no-cli-pager >/dev/null

echo "Citizen page: ${SITE_URL%/}/"
echo "Officer page: ${SITE_URL%/}/officer.html"
