// Fills a throwaway local PostgreSQL with a fleet to look at, for local work
// only. From this folder, with DATABASE_URL in .env.local:
//
//   pnpm seed:local     (or: pnpm --filter fleet seed:local from the root)
//
// It refuses anything but a database on this machine, and production. Each
// run empties the database's tables and fills them again: Better Auth's
// tables (with one operator to sign in as) and the fleet's (8 approved boxes
// in every state the pages draw, their events, faults and 30 days of
// check-ins, and 2 boxes waiting for approval). The operator is FLEET_DEV_EMAIL and
// FLEET_DEV_PASSWORD if they are set, else ops@bigappleconnect.local with the
// password local-fleet-dev-pass.
import { createHash } from "node:crypto";
import { authSchemaFor } from "../lib/auth-schema.ts";
import { createOperator, getAuth } from "../lib/auth.ts";
import { dsqlHost, getDsqlPool, localDatabaseUrl, reserveSetupCode, SCHEMA, SEED, SHIPPING_MIGRATIONS } from "../app/dsql.ts";
import { hourOf, lastDays, type DiagnosticInput, type Health } from "../app/model.ts";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// Whether a connection string names a database on this machine: a local
// host name, or no host at all or a socket folder (?host=/tmp), which libpq
// reads as the local socket.
function isLocalDatabaseUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return false;
  // Every ?host= must be local (a repeated one must not slip a remote host
  // past the check), and so must the host in the address itself.
  const sockets = parsed.searchParams.getAll("host");
  if (!sockets.every((socket) => socket.startsWith("/") || LOCAL_HOSTS.has(socket))) return false;
  return parsed.hostname === "" || LOCAL_HOSTS.has(parsed.hostname);
}

function refuse(reason: string): never {
  console.error(`seed:local refused: ${reason}`);
  process.exit(2);
}

const url = process.env.DATABASE_URL;
if (process.env.NODE_ENV === "production") refuse("NODE_ENV is production.");
if (dsqlHost()) refuse("a DSQL cluster is set (DSQL_CLUSTER_ENDPOINT or PGHOST). This only seeds a local PostgreSQL.");
if (!url) refuse("DATABASE_URL is not set. Put DATABASE_URL=postgres://localhost:5432/fleet_dev in .env.local.");
if (!isLocalDatabaseUrl(url)) refuse("DATABASE_URL is not a database on this machine (localhost, 127.0.0.1 or a local socket).");
if (localDatabaseUrl() !== url) refuse("DATABASE_URL is not the database the app would use.");

// The newest release, asked of GitHub the way the app asks, so the boxes
// seeded "up to date" are. Without an answer, the newest tag at the time of
// writing.
async function latestRelease() {
  const response = await fetch("https://github.com/malewis5/big-apple-connect-box/releases/latest", {
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  const tag = response?.headers.get("location")?.match(/\/releases\/tag\/(v\d+\.\d+\.\d+)$/)?.[1];
  return tag ?? "v0.1.5";
}

// A release some patches before another: v0.1.5 back 2 is v0.1.3.
function before(tag: string, back: number) {
  const [major, minor, patch] = tag.slice(1).split(".").map(Number);
  return patch >= back ? `v${major}.${minor}.${patch - back}` : `v${major}.${Math.max(minor - 1, 0)}.${9 - (back - patch - 1)}`;
}

// A box's key is the SHA-256 of its public key, as the check-in makes it.
function identity(name: string) {
  const pubkey = createHash("sha256").update(`fleet-seed-pubkey:${name}`).digest("hex");
  return { pubkey, key: createHash("sha256").update(Buffer.from(pubkey, "hex")).digest("hex") };
}

const health = (overrides: Partial<Health> = {}): Health => ({
  pings_24h: 24,
  last_ping_age_s: 45,
  last_scan_age_s: 2 * 3600,
  last_scan_passed: true,
  db_mb: 38.4,
  last_error: "none",
  ...overrides,
});

type Seed = {
  name: string;
  // Hours since its last check-in, and since its first.
  age: number;
  firstDaysAgo: number;
  version: string;
  uptime_s: number;
  last_result: string;
  health: Health | null;
  // Events, oldest first: hours ago, type, from, to.
  events: [number, string, string?, string?][];
  // Faults: the diagnostic, how many, and hours ago first and last seen.
  faults?: [Fault, number, number, number][];
};

type Fault = Pick<DiagnosticInput, "code" | "subsystem" | "message" | "site"> & Partial<Pick<DiagnosticInput, "http_status" | "exit_code">>;
// Scrubbed the way apps/box/diag scrubs them.
const FAULTS = {
  busy: { code: "db.busy", subsystem: "store", message: "sqlite busy: database is locked (5) (SQLITE_BUSY)", site: "store/store.go:112" },
  dns: { code: "dns.timeout", subsystem: "ping", message: "lookup locate.measurementlab.net on [redacted]:53: read udp [redacted]:41237->[redacted]:53: i/o timeout", site: "ping/ping.go:73" },
  tls: { code: "net.tls", subsystem: "upload", message: "Post \"https://fleet.bigappleconnect.org/api/upload\": tls: failed to verify certificate: x509: certificate has expired or is not yet valid", site: "outbox/upload.go:57" },
  fetch: { code: "update.fetch_failed", subsystem: "update", message: "fetch failed: GET https://github.com/malewis5/big-apple-connect-box/releases/download: 503 Service Unavailable", site: "update/fetch.go:41", http_status: 503 },
  rollback: { code: "update.rollback", subsystem: "update", message: "selftest failed after install: exit status 1; rolled back", site: "update/install.go:132", exit_code: 1 },
  ndt7: { code: "scan.ndt7_failed", subsystem: "scan", message: "ndt7 download: websocket: bad handshake", site: "scan/ndt7.go:88" },
} satisfies Record<string, Fault>;

async function main() {
  const now = new Date();
  const at = (hoursAgo: number) => hourOf(new Date(now.getTime() - hoursAgo * 3_600_000));
  const latest = await latestRelease();
  const [older, oldest] = [before(latest, 1), before(latest, 2)];

  const boxes: Seed[] = [
    {
      name: "astoria", age: 0, firstDaysAgo: 64, version: latest, uptime_s: 12 * 86_400 + 4 * 3600, last_result: "updated",
      health: health({ pings_24h: 24, db_mb: 41.2 }),
      events: [[64 * 24, "first seen"], [9 * 24, "version", older, latest], [9 * 24, "result", "up to date", "updated"]],
      faults: [[FAULTS.busy, 2, 30, 6]],
    },
    {
      name: "bushwick", age: 1, firstDaysAgo: 52, version: latest, uptime_s: 3 * 86_400 + 7 * 3600, last_result: "up to date",
      health: health({ pings_24h: 23, last_ping_age_s: 1800, db_mb: 29.7 }),
      events: [[52 * 24, "first seen"], [8 * 24, "version", older, latest], [3 * 24 + 7, "restarted"]],
      faults: [[FAULTS.busy, 5, 50, 1], [FAULTS.ndt7, 1, 20, 20]],
    },
    {
      name: "chelsea", age: 0, firstDaysAgo: 40, version: latest, uptime_s: 6 * 86_400, last_result: "up to date",
      health: health({ pings_24h: 22, last_scan_age_s: 3600, last_scan_passed: false, db_mb: 55.1 }),
      events: [[40 * 24, "first seen"], [7 * 24, "version", older, latest]],
      faults: [[FAULTS.ndt7, 4, 70, 1], [FAULTS.tls, 3, 12, 2]],
    },
    {
      name: "dumbo", age: 2, firstDaysAgo: 33, version: older, uptime_s: 19 * 86_400, last_result: "fetch failed",
      health: health({ pings_24h: 17, last_ping_age_s: 5400, last_error: "network", db_mb: 33.9 }),
      events: [[33 * 24, "first seen"], [20 * 24, "version", oldest, older], [2 * 24, "result", "up to date", "fetch failed"]],
      faults: [[FAULTS.fetch, 2, 48, 2], [FAULTS.dns, 17, 60, 3]],
    },
    {
      name: "flatbush", age: 0, firstDaysAgo: 28, version: oldest, uptime_s: 2 * 86_400 + 3600, last_result: "rolled back",
      health: health({ pings_24h: 20, last_ping_age_s: 600, last_error: "dns", db_mb: 47.0 }),
      events: [
        [28 * 24, "first seen"],
        [3 * 24, "version", oldest, latest],
        [2 * 24 + 1, "version", latest, oldest],
        [2 * 24 + 1, "result", "updated", "rolled back"],
        [2 * 24 + 1, "restarted"],
      ],
      faults: [[FAULTS.rollback, 1, 49, 49], [FAULTS.dns, 9, 40, 0]],
    },
    {
      name: "greenpoint", age: 1, firstDaysAgo: 21, version: older, uptime_s: 9 * 86_400, last_result: "skipped",
      health: health({ pings_24h: 24, db_mb: 22.6 }),
      events: [[21 * 24, "first seen"], [5 * 24, "result", "verify failed", "skipped"]],
      faults: [[FAULTS.busy, 1, 5, 5], [FAULTS.tls, 2, 30, 26]],
    },
    {
      name: "harlem", age: 40, firstDaysAgo: 47, version: oldest, uptime_s: 15 * 86_400, last_result: "verify failed",
      health: health({ pings_24h: 6, last_ping_age_s: 7200, last_scan_age_s: 30 * 3600, db_mb: 61.8 }),
      events: [[47 * 24, "first seen"], [6 * 24, "result", "up to date", "verify failed"]],
      faults: [[FAULTS.dns, 31, 140, 40], [FAULTS.ndt7, 6, 100, 41]],
    },
    {
      name: "inwood", age: 5, firstDaysAgo: 2, version: latest, uptime_s: 14 * 3600, last_result: "",
      health: null,
      events: [[2 * 24, "first seen"]],
    },
  ];

  const pending = [
    { name: "jamaica", firstHoursAgo: 20, age: 0, version: latest },
    { name: "kensington", firstHoursAgo: 3, age: 1, version: older },
  ];

  const pool = getDsqlPool();
  for (const statement of [...authSchemaFor("postgres"), ...SCHEMA, ...SHIPPING_MIGRATIONS, SEED]) await pool.query(statement);

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // Reset fleet data only; leave Better Auth tables intact so re-seeding
    // does not sign out an operator's localhost browser session.
    await db.query("TRUNCATE boxes, setup_codes, pending_boxes, pending_slots, events, checkin_days, diagnostics");

    const INSERT_BOX = (table: string) =>
      `INSERT INTO ${table} (box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result, health_json) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
    const days = lastDays(now);

    for (const [place, box] of boxes.entries()) {
      const { key, pubkey } = identity(box.name);
      const lastSeen = at(box.age);
      const setupCode = await reserveSetupCode(db, key);
      const shippedAt = place === 1 ? at(48) : place === 7 ? now.toISOString() : null;
      await db.query(
        "INSERT INTO boxes (box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result, health_json, setup_code, shipped_at, post_ship_seen) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        [key, pubkey, at(box.firstDaysAgo * 24), lastSeen, box.version, box.uptime_s, box.last_result,
          box.health && JSON.stringify(box.health), setupCode, shippedAt, place !== 7],
      );
      for (const [hoursAgo, type, from, to] of box.events)
        await db.query("INSERT INTO events (box_key, at, type, from_value, to_value) VALUES ($1, $2, $3, $4, $5)", [
          key, at(hoursAgo), type, from ?? null, to ?? null,
        ]);
      for (const [fault, count, firstAgo, lastAgo] of box.faults ?? [])
        await db.query(
          "INSERT INTO diagnostics (box_key, version, code, site, subsystem, message, http_status, exit_code, count, first_seen, last_seen) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
          [key, box.version, fault.code, fault.site, fault.subsystem, fault.message, fault.http_status ?? null, fault.exit_code ?? null, count, at(firstAgo), at(lastAgo)],
        );
      // About one check-in an hour, with a few quiet hours here and there,
      // from the day it was first seen to the day it was last seen.
      const first = at(box.firstDaysAgo * 24).slice(0, 10);
      for (const [index, day] of days.entries()) {
        if (day < first || day > lastSeen.slice(0, 10)) continue;
        const today = day === now.toISOString().slice(0, 10);
        const full = today ? now.getUTCHours() + 1 : day === lastSeen.slice(0, 10) ? Number(lastSeen.slice(11, 13)) + 1 : 24;
        const quiet = (index * 7 + place * 3) % 9 === 0 ? 6 : (index + place) % 4;
        await db.query("INSERT INTO checkin_days (box_key, day, n) VALUES ($1, $2, $3)", [key, day, Math.max(full - quiet, 1)]);
      }
    }

    for (const box of pending) {
      const { key, pubkey } = identity(box.name);
      await db.query(INSERT_BOX("pending_boxes"), [
        key, pubkey, at(box.firstHoursAgo), at(box.age), box.version, 2 * 3600, "up to date", JSON.stringify(health()),
      ]);
    }
    await db.query(
      "INSERT INTO pending_slots (id, count) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET count = EXCLUDED.count",
      [pending.length],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }

  const email = process.env.FLEET_DEV_EMAIL || "ops@bigappleconnect.local";
  const password = process.env.FLEET_DEV_PASSWORD || "local-fleet-dev-pass";
  const auth = getAuth();
  const context = await auth.$context;
  if (!(await context.internalAdapter.findUserByEmail(email.trim().toLowerCase(), { includeAccounts: false }))) {
    await createOperator(auth, { email, name: "Local operator", password });
  }

  const host = new URL(url!);
  console.log(
    `Seeded ${host.host || "local socket"}${host.pathname}: ${boxes.length} boxes, ${boxes.reduce((n, box) => n + (box.faults?.length ?? 0), 0)} diagnostics, ${pending.length} pending, target release ${latest}.`,
  );
  console.log(`Sign in at http://localhost:3001/sign-in as ${email}.`);
  await pool.end();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
