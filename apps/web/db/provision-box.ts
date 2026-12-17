import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { generateClaimKey, normalizeClaimKey } from "../lib/claims/key.ts";
import { hashToken, type ProvisionBoxInput } from "../lib/measurements/model.ts";
import { renderBoxLabelSvg } from "../lib/measurements/qr.ts";
import { ConflictError } from "../lib/measurements/store.ts";
import { parseProvisionBox, ValidationError } from "../lib/measurements/validate.ts";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
export const DEFAULT_SITE_URL = "https://www.bigappleconnect.com";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

// Only intentional diagnostics are safe to print. In particular, never echo
// argv parsing errors, JSON input, HTTP response bodies or database errors.
class CliError extends Error {}

function generateBoxId(): string {
  let suffix = "";
  for (const b of randomBytes(8)) suffix += CROCKFORD[b % CROCKFORD.length];
  return `bac_${suffix}`;
}

export function validateOrigin(raw: string, flag = "URL"): string {
  const url = URL.parse(raw);
  if (
    !url ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    raw.includes("?") ||
    raw.includes("#") ||
    !(url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)))
  ) {
    throw new CliError(
      `${flag} must be an HTTPS origin, without credentials, path, query or fragment (HTTP allowed on localhost)`,
    );
  }
  return url.origin;
}

function usage(): string {
  return [
    "Usage: pnpm --filter web db:provision --prepare [options]",
    "       pnpm --filter web db:provision --register <dir> [--api-url <origin>]",
    "",
    "1. Prepare locally. No API or database call is made.",
    "   --out-dir <path>      New private folder (default: <repo>/provisioned/<box_id>)",
    `   --site-url <origin>   Claim page and ingest site (default: ${DEFAULT_SITE_URL})`,
    "   --development <name>  Optional NYCHA development (no apartment number)",
    "   --isp <slug>          Optional ISP slug (e.g. optimum, spectrum)",
    "   --claim-key-stdin     Read one key from a pipe or private file instead of generating it",
    "   --dry-run             Alias for --prepare",
    "",
    "2. Flash only upload.json to the Pi. Verify the flash before registering.",
    "   Keep label.svg private; the QR opens /claim and the printed key grants access.",
    "",
    "3. Register from the prepared directory. Retry with the same directory.",
    "   --api-url <origin>    POST to /api/v1/boxes using PROVISION_API_KEY;",
    "                         omit to use DATABASE_URL directly instead",
    "   -h, --help            Show this help",
  ].join("\n");
}

function readOptions() {
  try {
    return parseArgs({
      options: {
        prepare: { type: "boolean" },
        register: { type: "string" },
        development: { type: "string" },
        isp: { type: "string" },
        "site-url": { type: "string" },
        "api-url": { type: "string" },
        "out-dir": { type: "string" },
        "claim-key-stdin": { type: "boolean" },
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch {
    throw new CliError("Invalid arguments. Use --help; never put a Claim Key on the command line.");
  }
}

async function readClaimKey(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliError("Redirect --claim-key-stdin from a pipe or private file, not an echoing terminal.");
  }
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 256) throw new CliError("Claim Key input is too long");
  }
  return input.replace(/\r?\n$/, "");
}

// The store represents an unused legacy credential as null. Don't serialize
// that field (or any unknown fields from a saved file) on disk or over HTTP.
function registrationPayload(input: ProvisionBoxInput) {
  const { box_id, ingest_token_hash, claim_key_hash, development, isp } = input;
  if (!claim_key_hash || input.view_token_hash !== null) {
    throw new CliError("Expected a claimable box registration");
  }
  return { box_id, ingest_token_hash, claim_key_hash, development, isp };
}

interface PrepareOptions {
  siteUrl?: string;
  outDir?: string;
  development?: string;
  isp?: string;
  claimKey?: string;
}

/** Offline only. The returned SVG contains the private Claim Key; do not log it. */
export async function prepare(options: PrepareOptions = {}) {
  const siteUrl = validateOrigin(options.siteUrl ?? DEFAULT_SITE_URL, "--site-url");
  const boxId = generateBoxId();
  const ingestToken = randomBytes(32).toString("base64url");
  const claimKey = options.claimKey === undefined
    ? generateClaimKey()
    : normalizeClaimKey(options.claimKey);
  if (!claimKey) {
    throw new CliError("Expected one 12-character Claim Key (no 0, 1, O, I or L)");
  }
  const registration = registrationPayload(
    parseProvisionBox({
      box_id: boxId,
      ingest_token_hash: hashToken(ingestToken),
      claim_key_hash: hashToken(claimKey),
      development: options.development?.trim() || null,
      isp: options.isp?.trim().toLowerCase() || null,
    }),
  );
  const upload = { endpoint: `${siteUrl}/api/v1/ingest`, ingest_token: ingestToken };
  const label = renderBoxLabelSvg({ boxId, siteUrl, claimKey });
  const dir = path.resolve(options.outDir ?? path.join(REPO_ROOT, "provisioned", boxId));

  // Never overwrite another identity or chmod an operator's existing folder.
  // Write the registration last: an interrupted preparation is not registrable.
  const writePrivate = (name: string, contents: string) =>
    writeFile(path.join(dir, name), contents, { flag: "wx", mode: 0o600 });
  try {
    await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 });
    await writePrivate("upload.json", `${JSON.stringify(upload, null, 2)}\n`);
    await writePrivate("label.svg", label);
    await writePrivate("registration.json", `${JSON.stringify(registration, null, 2)}\n`);
  } catch {
    throw new CliError("Preparation failed. Do not flash; use a new, writable --out-dir.");
  }
  return { boxId, dir, label };
}

async function registerViaApi(origin: string, input: ProvisionBoxInput) {
  const apiKey = process.env.PROVISION_API_KEY;
  if (!apiKey) throw new CliError("PROVISION_API_KEY is required with --api-url");
  const response = await fetch(`${origin}/api/v1/boxes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(registrationPayload(input)),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 201) {
    throw new CliError(`Registration API returned HTTP ${response.status}`);
  }
  if ((await response.json())?.box_id !== input.box_id) {
    throw new CliError("Registration API did not confirm the expected device ID");
  }
}

async function registerViaDatabase(input: ProvisionBoxInput) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString || !["postgres:", "postgresql:"].includes(URL.parse(connectionString)?.protocol ?? "")) {
    throw new CliError("Use --api-url with PROVISION_API_KEY or set a valid DATABASE_URL");
  }
  const { Pool } = await import("pg");
  const { PostgresMeasurementsStore } = await import("../lib/measurements/postgres-store.ts");
  const pool = new Pool({ connectionString });
  try {
    await new PostgresMeasurementsStore(pool).provisionBox(input);
  } catch (err) {
    if (err instanceof ConflictError) throw new CliError("Conflicting box registration");
    throw new CliError("Database registration failed; check the connection and migrations");
  } finally {
    await pool.end();
  }
}

/** Register only after a verified flash. Omit apiUrl to use DATABASE_URL. */
export async function register(dir: string, apiUrl?: string): Promise<string> {
  // Registration (including retries) needs only hashes, never the plaintext
  // credentials from the Pi config or label. A failure must not rotate either.
  let input: ProvisionBoxInput;
  try {
    const saved = await readFile(path.join(dir, "registration.json"), "utf8");
    input = parseProvisionBox(JSON.parse(saved));
    registrationPayload(input);
  } catch {
    throw new CliError("Cannot read a valid registration.json. Use the original prepared directory.");
  }
  try {
    if (apiUrl !== undefined) {
      await registerViaApi(validateOrigin(apiUrl, "--api-url"), input);
    } else {
      await registerViaDatabase(input);
    }
  } catch (err) {
    const detail = err instanceof CliError ? err.message : "Registration unconfirmed";
    throw new CliError(`${detail}. Files kept for ${input.box_id}; retry --register with the same directory.`);
  }
  return input.box_id;
}

async function main() {
  const options = readOptions();
  if (options.help) return console.log(usage());
  if (options.prepare || options["dry-run"]) {
    if (options.register !== undefined || options["api-url"] !== undefined) {
      throw new CliError("Do not combine preparation and registration options");
    }
    const { boxId, dir } = await prepare({
      siteUrl: options["site-url"],
      outDir: options["out-dir"],
      development: options.development,
      isp: options.isp,
      claimKey: options["claim-key-stdin"] ? await readClaimKey() : undefined,
    });
    console.log(`Prepared ${boxId} (not registered) in ${dir}`);
    console.log("Flash only upload.json to /data/big-apple-connect-box/upload.json. Keep label.svg private.");
    console.log("After verifying the flash, use --register with this directory.");
    return;
  }
  if (!options.register) {
    throw new CliError("Choose --prepare or --register <dir>. See --help.");
  }
  if (
    options.development !== undefined ||
    options.isp !== undefined ||
    options["site-url"] !== undefined ||
    options["out-dir"] !== undefined ||
    options["claim-key-stdin"]
  ) {
    throw new CliError("--register reuses the prepared identity; do not pass preparation options");
  }
  const boxId = await register(options.register, options["api-url"]);
  console.log(`Registered ${boxId}`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(
      err instanceof CliError || err instanceof ValidationError
        ? err.message
        : "Provisioning failed. Check the inputs and site URL length.",
    );
    process.exitCode = 1;
  });
}
