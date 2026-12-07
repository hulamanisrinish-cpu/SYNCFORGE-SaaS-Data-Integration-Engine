#!/bin/sh
set -eu
API_URL="${API_URL:-http://localhost:3000}"
WEB_URL="${WEB_URL:-http://localhost:8080}"
curl -fsS "$API_URL/health" >/dev/null
curl -fsS "$API_URL/ready" >/dev/null
curl -fsS "$API_URL/metrics" >/dev/null
curl -fsS "$WEB_URL/" >/dev/null
curl -fsS "$API_URL/docs/openapi.json" >/dev/null
START="$(curl -fsS -X POST "$API_URL/sync" -H 'Content-Type: application/json' -d '{"sources":["payments"]}')"
JOB_ID="$(node -e "process.stdout.write(JSON.parse(process.argv[1]).jobId)" "$START")"
i=0
while [ "$i" -lt 20 ]; do
  STATUS="$(curl -fsS "$API_URL/status")"
  LOGS="$(curl -fsS "$API_URL/logs?page=1&pageSize=100&source=payments")"
  if node -e "const d=JSON.parse(process.argv[1]).data.find(x=>x.jobId===process.argv[2]);process.exit(d?.status==='success'?0:1)" "$LOGS" "$JOB_ID"; then break; fi
  i=$((i + 1)); sleep 1
done
node -e "const d=JSON.parse(process.argv[1]).data.find(x=>x.source==='payments');if(d?.status!=='success'||d.records!==20)throw new Error('Expected 20 synchronized payments')" "$STATUS"
START="$(curl -fsS -X POST "$API_URL/sync" -H 'Content-Type: application/json' -d '{"sources":["payments"]}')"
JOB_ID="$(node -e "process.stdout.write(JSON.parse(process.argv[1]).jobId)" "$START")"
i=0
while [ "$i" -lt 20 ]; do
  LOGS="$(curl -fsS "$API_URL/logs?page=1&pageSize=100&source=payments")"
  if node -e "const d=JSON.parse(process.argv[1]).data.find(x=>x.jobId===process.argv[2]);process.exit(d?.status==='success'?0:1)" "$LOGS" "$JOB_ID"; then break; fi
  i=$((i + 1)); sleep 1
done
RECORDS="$(curl -fsS "$API_URL/records?page=1&pageSize=1&source=payments")"
node -e "const d=JSON.parse(process.argv[1]);if(d.pagination.total!==20)throw new Error('Repeat sync created duplicates')" "$RECORDS"
echo "SyncFlow full-stack verification passed"
