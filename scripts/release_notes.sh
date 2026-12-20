#!/usr/bin/env bash
# Prints the GitHub Release notes for a version tag, e.g. v2026-12-20.5:
#   bash scripts/release_notes.sh v2026-12-20.5 > notes.md
# The notes are the CHANGELOG.md section of the tag's date ("## 2026-12-20"), so the hot fixes of one day share that day's notes,
# followed by how to get the image. Used by .github/workflows/release.yml; also safe to run locally.
set -euo pipefail

tag="${1:?usage: release_notes.sh vYYYY-MM-DD.HF}"
day=$(printf '%s' "$tag" | sed -nE 's/^v([0-9]{4}-[0-9]{2}-[0-9]{2})\.[0-9]+$/\1/p')
[ -n "$day" ] || { echo "not a release version: $tag" >&2; exit 1; }
changelog="$(dirname "$0")/../CHANGELOG.md"

# The lines after "## <day>" up to the next "## " heading, with the "### " headings made one level smaller for the release page
section=$(awk -v d="## $day" '
  $0 == d { on = 1; next }
  on && /^## / { exit }
  on { sub(/^### /, "#### "); print }
' "$changelog" | sed -e '/./,$!d')   # drop leading blank lines

if [ -n "$section" ]; then
  printf '### Changes on %s\n\n%s\n' "$day" "$section"
else
  printf 'Maintenance release. The full history is in [CHANGELOG.md](https://github.com/atsob/Oikos/blob/main/CHANGELOG.md).\n'
fi

cat <<EOF

---

**Get it:** \`docker pull atsob/oikos:${tag}\` (also tagged \`latest\`), or upgrade an install made with \`install.sh\` by running \`bash install.sh --upgrade\`.
Install guide: [INSTALL.md](https://github.com/atsob/Oikos/blob/main/INSTALL.md) · Live demo: <https://demo.allabout360c.com> · About Oikos: <https://allabout360c.com/oikos/>
EOF
