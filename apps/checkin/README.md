# `apps/checkin`

Public device API (`checkin.bigappleconnect.com`) exposing two EdDSA JWS routes:

- `POST /v1/enroll` — claims an open enrollment window on `canary` (`enrollment_open_until > now()`) and inserts a `pending` box.
- `POST /v1/checkin` — authenticates an `active` box, records runtime health + optional `attempt_event`, and returns the next check-in interval and update/rollback directive with a `2h15m` private Blob signed `GET` URL.

All non-200 responses use `{ "error": string, "retry_after_s"?: number }` (`403` errors: `enrollment_closed`, `pending`, `rejected`, `retired`; `401`: signature/clock/path; `409`: `REPLAY`; `413`: `BODY_TOO_LARGE`; `415`: `UNSUPPORTED_MEDIA_TYPE`).

## Required Vercel Configuration

- **Database (`S6`):** Set `DATABASE_URL` (Sensitive) to the pooled Neon connection string for the SQL-provisioned `bac_checkin` role (`packages/fleet-db/sql/roles.sql`), never the database owner.
- **Blob (`S1`/`S3`):** Link the private Vercel Blob store to this project so `@vercel/blob` authenticates via Vercel OIDC (no static read-write token).
- **Flags:** `ota-paused` and `checkin-interval-s` live on `big-apple-connect-checkin` (single source of truth). `ota-paused` fails closed (`true`) if flag evaluation errors. `apps/fleet` reads `ota-paused` from this project via Vercel Flags Project Connections (`CHECKIN_FLAGS_PROJECT_ID`).

## Vercel Firewall Rules (`S7`)

Go `net/http` agents cannot solve JS Security Checkpoints. Configure `apps/checkin` as its own Vercel project with:

- **Bot Protection / AI Bots:** Off.
- **Attack Challenge Mode:** Never enabled (exclude from team-level challenge rules).
- **Custom Rules (allow `POST /v1/*` only, rate limit returning `429` — never `challenge`):**

```sh
# Block anything other than POST /v1/enroll or POST /v1/checkin
vercel firewall rules add "Allow POST /v1 only" \
  --condition '{"type":"path","op":"ninc","value":["/v1/enroll","/v1/checkin"]}' \
  --or \
  --condition '{"type":"method","op":"neq","value":"POST"}' \
  --action deny

# Per-IP rate limit returning 429 (never challenge)
vercel firewall rules add "Rate limit device API" \
  --condition '{"type":"path","op":"pre","value":"/v1/"}' \
  --action rate_limit \
  --rate-limit-action rate_limit \
  --rate-limit-requests 60 \
  --rate-limit-window 60

# Publish staged draft rules
vercel firewall publish
```

## Live Go WAF Smoke Check (`S7`)

After deploying `apps/checkin`, verify with Go's `net/http` (testing Go's actual TLS/HTTP fingerprint, not `curl`) that `User-Agent: bac-fleet-agent/smoke` receives JSON `400` rather than a JS challenge HTML page:

```sh
cat <<'EOF' > /tmp/waf_smoke.go
package main
import ("fmt"; "io"; "net/http"; "strings")
func main() {
  req, _ := http.NewRequest("POST", "https://checkin.bigappleconnect.com/v1/checkin", strings.NewReader("invalid"))
  req.Header.Set("User-Agent", "bac-fleet-agent/smoke")
  req.Header.Set("Content-Type", "application/jose")
  res, err := http.DefaultClient.Do(req)
  if err != nil { panic(err) }
  defer res.Body.Close()
  body, _ := io.ReadAll(res.Body)
  fmt.Printf("%d %s %s\n", res.StatusCode, res.Header.Get("Content-Type"), strings.TrimSpace(string(body)))
}
EOF
go run /tmp/waf_smoke.go && rm /tmp/waf_smoke.go
# Expected: 400 application/json; charset=utf-8 {"error":"INVALID_JWS"}
```
