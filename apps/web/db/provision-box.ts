import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { hashToken, type ProvisionBoxInput } from "../lib/measurements/model.ts";
import { PostgresMeasurementsStore } from "../lib/measurements/postgres-store.ts";
import { renderBoxLabelSvg } from "../lib/measurements/qr.ts";
import { ConflictError } from "../lib/measurements/store.ts";
import { parseProvisionBox } from "../lib/measurements/validate.ts";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const DEFAULT_SITE_URL = "https://www.bigappleconnect.com";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

/**
 * Thrown only when the server or database definitively rejected registration
 * without committing the box row, making it safe to delete local credentials.
 */
class DefinitiveRegistrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefinitiveRegistrationError";
  }
}

function generateBoxId(): string {
  const bytes = randomBytes(8);
  let suffix = "";
  for (const b of bytes) {
    suffix += CROCKFORD[b % CROCKFORD.length];
  }
  return `bac_${suffix}`;
}

function generateToken(byteCount: number): string {
  return randomBytes(byteCount).toString("base64url");
}

function validateBaseUrl(raw: string, flagName: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${flagName} must be a valid URL`);
  }
  if (u.search || u.hash) {
    throw new Error(`${flagName} must not include a query string or fragment`);
  }
  if (u.username || u.password) {
    throw new Error(`${flagName} must not include credentials`);
  }
  if (u.protocol === "https:") {
    return u;
  }
  if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname)) {
    return u;
  }
  throw new Error(
    `${flagName} must use https:// (http:// is only allowed for localhost)`,
  );
}

function usage(): string {
  return [
    "Usage: pnpm --filter web db:provision [options]",
    "",
    "Generates a random box_id, 256-bit ingest_token, and 128-bit view_token,",
    "writes upload.json and printable label.svg (both mode 0600, exclusive),",
    "and registers the hashed tokens via POST /api/v1/boxes (or DATABASE_URL).",
    "",
    "Options:",
    "  --development <name>   Optional NYCHA development tag (no apartment #)",
    "  --isp <slug>           Optional ISP slug (e.g. optimum, spectrum)",
    "  --site-url <url>       Public base URL for QR + ingest (default: https://www.bigappleconnect.com)",
    "  --api-url <url>        Register over HTTPS via <url>/api/v1/boxes using PROVISION_API_KEY",
    "  --out-dir <path>       Output folder (default: <repo>/provisioned/<box_id>)",
    "  --show-url             Print the secret resident URL to stdout",
    "  --dry-run              Generate files locally without registering in DB/API",
    "  -h, --help             Show this help",
  ].join("\n");
}

async function registerViaApi(
  apiUrl: URL,
  apiKey: string,
  payload: ProvisionBoxInput,
): Promise<void> {
  const endpoint = `${apiUrl.toString().replace(/\/+$/, "")}/api/v1/boxes`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = await res.text();
    const message = `POST ${endpoint} failed (HTTP ${res.status}): ${text}`;
    if (res.status >= 400 && res.status < 500) {
      throw new DefinitiveRegistrationError(message);
    }
    throw new Error(message);
  }
}

async function registerViaDatabase(
  connectionString: string,
  payload: ProvisionBoxInput,
): Promise<void> {
  const pool = new Pool({ connectionString });
  try {
    const store = new PostgresMeasurementsStore(pool);
    await store.provisionBox(payload);
  } catch (err) {
    if (err instanceof ConflictError) {
      throw new DefinitiveRegistrationError(err.message);
    }
    // A Drizzle error can include the query parameters. Do not print them.
    throw new Error("Database registration failed; check the connection and migrations");
  } finally {
    await pool.end();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      development: { type: "string" },
      isp: { type: "string" },
      "site-url": { type: "string" },
      "api-url": { type: "string" },
      "out-dir": { type: "string" },
      "show-url": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(usage());
    return;
  }

  // 1. Validate all URLs, inputs, and QR capacity BEFORE touching disk or DB.
  const siteUrlObj = validateBaseUrl(
    values["site-url"] ?? DEFAULT_SITE_URL,
    "--site-url",
  );
  const siteUrl = siteUrlObj.toString().replace(/\/+$/, "");

  let apiUrlObj: URL | null = null;
  if (values["api-url"]) {
    apiUrlObj = validateBaseUrl(values["api-url"], "--api-url");
  }

  let dbTargetLabel: string | null = null;
  if (!values["dry-run"]) {
    if (apiUrlObj && !process.env.PROVISION_API_KEY) {
      throw new Error("PROVISION_API_KEY is required when using --api-url");
    }
    if (!apiUrlObj) {
      if (!process.env.DATABASE_URL) {
        throw new Error(
          "Set --api-url + PROVISION_API_KEY, set DATABASE_URL, or pass --dry-run",
        );
      }
      try {
        const dbUrl = new URL(process.env.DATABASE_URL);
        dbTargetLabel = `${dbUrl.hostname}:${dbUrl.port || "5432"}${dbUrl.pathname}`;
      } catch {
        throw new Error("DATABASE_URL must be a valid postgres:// URL");
      }
    }
  }

  if (apiUrlObj && apiUrlObj.origin !== siteUrlObj.origin) {
    console.warn(
      `Warning: --api-url origin (${apiUrlObj.origin}) differs from --site-url origin (${siteUrlObj.origin}).`,
    );
  }

  const boxId = generateBoxId();
  const ingestToken = generateToken(32); // 256-bit
  const viewToken = generateToken(16); // 128-bit (22 base64url chars)
  const development = values.development?.trim() || null;
  const isp = values.isp?.trim().toLowerCase() || null;

  const registration = parseProvisionBox({
    box_id: boxId,
    ingest_token_hash: hashToken(ingestToken),
    view_token_hash: hashToken(viewToken),
    development,
    isp,
  });

  const residentUrl = `${siteUrl}/b/${viewToken}`;
  const labelSvg = renderBoxLabelSvg({ boxId, url: residentUrl });
  const uploadJson = `${JSON.stringify(
    {
      endpoint: `${siteUrl}/api/v1/ingest`,
      ingest_token: ingestToken,
    },
    null,
    2,
  )}\n`;

  // 2. Write local files with strict permissions and exclusive creation (wx)
  // BEFORE registering remotely, so a local error can never orphan a DB row.
  const outDir = path.resolve(
    values["out-dir"] ?? path.join(REPO_ROOT, "provisioned", boxId),
  );
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await chmod(outDir, 0o700);

  const uploadPath = path.join(outDir, "upload.json");
  const labelPath = path.join(outDir, "label.svg");

  await writeFile(uploadPath, uploadJson, { mode: 0o600, flag: "wx" });
  try {
    await writeFile(labelPath, labelSvg, { mode: 0o600, flag: "wx" });
  } catch (err) {
    await rm(uploadPath, { force: true }).catch(() => {});
    throw err;
  }

  // 3. Register remotely last. Delete local files ONLY on a definitive
  // rejection (4xx / conflict); on timeouts, dropped connections, or 5xx,
  // keep the files so a committed box never loses its only copy of the tokens.
  let targetDesc = "dry-run (not registered)";
  if (!values["dry-run"]) {
    try {
      if (apiUrlObj) {
        targetDesc = apiUrlObj.origin;
        await registerViaApi(
          apiUrlObj,
          process.env.PROVISION_API_KEY!,
          registration,
        );
      } else {
        targetDesc = dbTargetLabel!;
        await registerViaDatabase(process.env.DATABASE_URL!, registration);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof DefinitiveRegistrationError) {
        await rm(uploadPath, { force: true }).catch(() => {});
        await rm(labelPath, { force: true }).catch(() => {});
        throw new Error(`Registration rejected for ${boxId}: ${msg}`);
      }
      throw new Error(
        `Registration unconfirmed for ${boxId} (${msg}). Local credentials were kept at ${outDir} — verify whether ${boxId} was created before retrying.`,
      );
    }
  }

  console.log(`Provisioned ${boxId} -> ${targetDesc}`);
  if (development || isp) {
    console.log(
      `  Metadata  : ${[development, isp].filter(Boolean).join(" / ")}`,
    );
  }
  if (values["show-url"]) {
    console.log(`  URL       : ${residentUrl}`);
  }
  console.log(
    `  Pi config : ${uploadPath} (0600 -> copy to /data/big-apple-connect-box/upload.json)`,
  );
  console.log(`  QR sticker: ${labelPath} (0600)`);
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
