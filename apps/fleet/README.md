# Fleet

The fleet's server. The boxes check in here, and the pages show how they are
doing. It has two kinds of address, kept apart:

- **For the boxes**, open to the internet: `POST /api/checkin` and
  `POST /api/upload`. Each is signed with the box's own Ed25519 key
  (`app/api/signed.ts`), so no session is asked for, and no secret is kept for
  either store. A box that is not approved can only join the pending list.
- **For the operator**, behind a sign-in: every page, and the Approve and
  Dismiss buttons. Sign-in is [Better Auth](https://better-auth.com) with an
  email and a password. Sign-up is off, so a stranger cannot make an account.

## Storage

- **Check-ins** are kept in Aurora DSQL (`app/dsql.ts`): `boxes`,
  `pending_boxes`, `pending_slots`, `events` and `checkin_days`. The tables are
  made on first use. At most 50 boxes can be pending, counted by one row
  (`pending_slots`) that every admission writes, so DSQL cannot let two boxes
  take the last place. A box not heard from for 90 days is forgotten, with its
  events; a pending box after 30 days; a day's count after 30. Reads leave out
  what has expired, and the store drops it when it is used, at most once an
  hour, in transactions of at most 500 rows (DSQL ends one that changes more
  than 3,000), at most 20 of them for each table in a sweep. A pending box that
  returns after 30 days starts over as new.
- **Batches** are kept in a private Vercel Blob store, as
  `batches/<box>/<sha256 of the file>.json.gz`, by `/api/upload` and only for
  an approved box. The same file sent twice is one file.
- **Operators** are kept in Better Auth's four tables (`lib/auth-schema.ts`) in
  the same DSQL cluster, with no foreign keys, and with the indexes that Better
  Auth's performance guide recommends (`CREATE INDEX ASYNC`, which is what DSQL
  takes).

## Settings

| Variable | What it is |
| --- | --- |
| `AWS_ROLE_ARN` | The IAM role that the project's Vercel OIDC token may assume. Not a secret |
| `AWS_REGION` | The region of the cluster. Vercel's Aurora DSQL integration sets it; if it is ever set by hand, use the cluster's region, because Vercel's own value follows the function. Not a secret |
| `PGHOST` | The cluster hostname from the integration. An explicit `DSQL_CLUSTER_ENDPOINT` overrides it |
| `PGUSER`, `PGDATABASE`, `PGPORT` | Also from the integration. Without them: `admin`, `postgres` and `5432` |
| `BETTER_AUTH_SECRET` | A long random string that signs the session cookie. It is the one secret here, and no store's credential. Make it with `openssl rand -base64 32` and keep it sensitive |
| `BETTER_AUTH_URL` | The address of this app, for example `https://fleet.bigappleconnect.com` |

For Blob, connect the store to the project with OIDC (`BLOB_STORE_ID`) and
revoke `BLOB_READ_WRITE_TOKEN`; the SDK then signs in with `VERCEL_OIDC_TOKEN`.

## The operator

Sign-up is off, so the owner's account is made once, from this folder, in the
real database:

```sh
vercel env pull .env.local --environment production
node --env-file=.env.local scripts/create-operator.ts you@example.com "Your Name"
```

It asks for a password of at least 12 characters and does not show it. It makes
Better Auth's tables if they are not there, and refuses an email that is an
operator already. Then sign in at `/sign-in`.

`proxy.ts` sends a request with no session cookie to `/sign-in`. That is only a
look for the cookie, so every page and both server actions ask Better Auth to
verify the session themselves (`lib/session.ts`, `app/pending-actions.ts`).
Better Auth's own rate limit applies to sign-in attempts.

A session is kept in a signed cookie for five minutes (`session.cookieCache`),
so a page costs no database call on most requests, and the lookup is made once
for a render with React's `cache`. Approve and Dismiss do not go by the cookie:
they ask the database, so a session that has been ended stops working for them
at once, and for the pages within five minutes. Work that can wait until the
response has gone (Better Auth's `backgroundTasks`) runs in Next.js's `after`.

## Local work

With neither `DSQL_CLUSTER_ENDPOINT` nor `PGHOST`, `next dev` keeps the fleet and the operators in
memory. Set `FLEET_DEV_EMAIL` and `FLEET_DEV_PASSWORD` to get an operator to sign
in as; they are forgotten when the server stops. `/api/upload` needs
`vercel env pull` for the Blob store. A production start without the cluster is
an error.

### Local PostgreSQL

To keep a fleet between restarts, point local work at a throwaway PostgreSQL
with `DATABASE_URL` in `.env.local` (gitignored):

```bash
createdb fleet_dev
cat > .env.local <<EOF
DATABASE_URL=postgres://localhost:5432/fleet_dev
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
BETTER_AUTH_URL=http://localhost:3001
EOF
pnpm --filter fleet seed:local
pnpm --filter fleet dev
```

`seed:local` makes Better Auth's tables and the fleet's, empties them, and
fills them again with 8 boxes in every state the pages draw, their events and
30 days of check-ins, 2 boxes waiting for approval, and an operator
(`ops@bigappleconnect.local` / `local-fleet-dev-pass`, or `FLEET_DEV_EMAIL` and
`FLEET_DEV_PASSWORD`). It refuses a database that is not on this machine, and
production. `DATABASE_URL` is read only outside production and only when no
DSQL cluster is set: a production build or start never uses it.

## Tests

Run `pnpm test` with Node 24 or newer. The same contract exercises the memory
store and the DSQL queries on an in-process SQLite database. Separate tests
model DSQL's optimistic conflicts and count writes per sweep transaction.
Better Auth uses its memory adapter. No cloud credentials are needed.
