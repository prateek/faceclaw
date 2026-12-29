#!/usr/bin/env bash
# Run the trunk cases, one scratch host per group, side by side. See README.md.
set -u
cd "$(dirname "$0")/../.."
: "${ORCA_CHECKOUT:?Set ORCA_CHECKOUT to a built stablyai/orca checkout}"
logs="${ORCA_LOGS:-$(mktemp -d)}"
mkdir -p "$logs"
npx tsc -p tests/tsconfig.json || exit 1
groups=(${ORCA_GROUPS:-turns requests losses places changes preview panes hosts})
pids=()
for group in "${groups[@]}"; do
  case "$group" in changes|preview|panes|hosts) file=trunk-phone.cjs ;; *) file=trunk-e2e.cjs ;; esac
  ORCA_GROUP="$group" node --test --test-reporter=spec "tests/orca/$file" >"$logs/$group.log" 2>&1 &
  pids+=($!)
done
failed=0
for index in "${!groups[@]}"; do
  if wait "${pids[$index]}"; then echo "pass  ${groups[$index]}"; else echo "FAIL  ${groups[$index]}  $logs/${groups[$index]}.log"; failed=1; fi
done
exit "$failed"
