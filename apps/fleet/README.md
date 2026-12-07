# Fleet

The fleet's server: the boxes check in here, and the page shows how they are
doing. It takes `POST /api/checkin` and `POST /api/upload` from the boxes, each
signed with the box's own Ed25519 key (`app/api/auth.ts`), and keeps no secret
for either store.

- **Check-ins** are kept in Aurora DSQL (`app/dsql-store.ts`): `boxes`,
  `pending_boxes` (at most 50), `events` and `checkin_days`. A box that is not
  approved goes to the pending list on the fleet page, and is let in with one
  click. The tables are made on first use.
- **Batches** are kept in a private Vercel Blob store, under
  `batches/<box>/`, by `/api/upload` and only for an approved box.

## Settings

All three for DSQL are public; none is a secret.

| Variable | What it is |
| --- | --- |
| `AWS_ROLE_ARN` | The IAM role that the project's Vercel OIDC token may assume |
| `AWS_REGION` | The region of the cluster; set it in the project, because Vercel's own value follows the function |
| `DSQL_CLUSTER_ENDPOINT` | The cluster's host name |

For Blob, connect the store to the project with OIDC (`BLOB_STORE_ID`) and
revoke `BLOB_READ_WRITE_TOKEN`; the SDK then signs in with `VERCEL_OIDC_TOKEN`.

With no `DSQL_CLUSTER_ENDPOINT`, `next dev` keeps the fleet in memory, and
`/api/upload` needs `vercel env pull` for the Blob store. A production start
without it is an error.

## Tests

`pnpm test` runs them with Node's own runner, with no network: the DSQL store
is tested against a pool that fakes the database, and the rest against the
store in memory.
