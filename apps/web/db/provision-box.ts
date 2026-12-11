import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { hashToken } from "../lib/measurements/model.ts";
import {
  applySchema,
  PostgresMeasurementsStore,
} from "../lib/measurements/postgres-store.ts";
import { renderBoxLabelSvg } from "../lib/measurements/qr.ts";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const DEFAULT_SITE_URL = "https://www.bigappleconnect.com";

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

function usage(): string {
  return [
    "Usage: pnpm --filter web db:provision [options]",
    "",
    "Generates a random box_id, 256-bit ingest_token, and 128-bit view_token,",
    "registers the hashed tokens via POST /api/v1/boxes (or DATABASE_URL),",
    "and writes upload.json (mode 0600) + printable label.svg.",
    "",
    "Options:",
    "  --development <name>   Optional NYCHA development tag (no apartment #)",
    "  --isp <name>           Optional ISP tag (e.g. optimum, spectrum)",
    "  --site-url <url>       Public base URL for QR + ingest (default: https://www.bigappleconnect.com)",
    "  --api-url <url>        Register over HTTPS via <url>/api/v1/boxes using PROVISION_API_KEY",
    "  --out-dir <path>       Output folder (default: ../../provisioned/<box_id>)",
    "  --dry-run              Generate files locally without registering in DB/API",
    "  --help                 Show this help",
  ].join("\n");
}

async function registerViaApi(
  apiBase: string,
  apiKey: string,
  payload: Record<string, string | null>,
): Promise<void> {
  const endpoint = `${apiBase.replace(/\/+$/, "")}/api/v1/boxes`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`POST ${endpoint} failed (HTTP ${res.status}): ${text}`);
  }
}

async function registerViaDatabase(
  connectionString: string,
  payload: {
    box_id: string;
    ingest_token_hash: string;
    view_token_hash: string;
    development: string | null;
    isp: string | null;
  },
): Promise<void> {
  const pool = new Pool({ connectionString });
  try {
    await applySchema(pool);
    const store = new PostgresMeasurementsStore(pool);
    await store.provisionBox(payload);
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
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    console.log(usage());
    return;
  }

  const siteUrl = (values["site-url"] ?? DEFAULT_SITE_URL).replace(/\/+$/, "");
  const boxId = generateBoxId();
  const ingestToken = generateToken(32); // 256-bit
  const viewToken = generateToken(16); // 128-bit (22 base64url chars)
  const development = values.development?.trim() || null;
  const isp = values.isp?.trim() || null;

  const registration = {
    box_id: boxId,
    ingest_token_hash: hashToken(ingestToken),
    view_token_hash: hashToken(viewToken),
    development,
    isp,
  };

  if (!values["dry-run"]) {
    if (values["api-url"]) {
      const apiKey = process.env.PROVISION_API_KEY;
      if (!apiKey) {
        throw new Error(
          "PROVISION_API_KEY is required when using --api-url",
        );
      }
      await registerViaApi(values["api-url"], apiKey, registration);
    } else if (process.env.DATABASE_URL) {
      await registerViaDatabase(process.env.DATABASE_URL, registration);
    } else {
      throw new Error(
        "Set --api-url + PROVISION_API_KEY, set DATABASE_URL, or pass --dry-run",
      );
    }
  }

  const outDir = path.resolve(
    values["out-dir"] ?? path.join(process.cwd(), "../../provisioned", boxId),
  );
  await mkdir(outDir, { recursive: true, mode: 0o700 });

  const uploadJson = `${JSON.stringify(
    {
      endpoint: `${siteUrl}/api/v1/ingest`,
      ingest_token: ingestToken,
    },
    null,
    2,
  )}\n`;
  const uploadPath = path.join(outDir, "upload.json");
  await writeFile(uploadPath, uploadJson, { mode: 0o600 });

  const residentUrl = `${siteUrl}/b/${viewToken}`;
  const labelSvg = renderBoxLabelSvg({ boxId, url: residentUrl });
  const labelPath = path.join(outDir, "label.svg");
  await writeFile(labelPath, labelSvg, { mode: 0o644 });

  console.log(`Provisioned ${boxId}${values["dry-run"] ? " (dry-run)" : ""}`);
  if (development || isp) {
    console.log(
      `  Metadata    : ${[development, isp].filter(Boolean).join(" / ")}`,
    );
  }
  console.log(`  Resident URL: ${residentUrl}`);
  console.log(`  Pi config   : ${uploadPath} (0600 -> copy to /data/big-apple-connect-box/upload.json)`);
  console.log(`  QR sticker  : ${labelPath}`);
}

await main();
