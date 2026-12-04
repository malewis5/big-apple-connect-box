#!/usr/bin/env node
// Reusable CI artifact uploader for apps/fleet's handleUploadPresigned endpoint.
// Run via: pnpm --filter fleet exec node ../../scripts/ci-upload-blob.mjs \
//   --kind bundle --board pi4 --build 1 --file /path/to/file.rugixb
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { uploadPresigned } from "@vercel/blob/client";

function parseCli() {
  const { values } = parseArgs({
    options: {
      kind: { type: "string" },
      board: { type: "string" },
      build: { type: "string" },
      file: { type: "string" },
      sha: { type: "string", default: process.env.GITHUB_SHA ?? "" },
      "fleet-url": { type: "string", default: "https://fleet.bigappleconnect.com" },
    },
  });

  const kind = values.kind;
  const board = values.board;
  const build = Number(values.build);
  const file = values.file;
  const sha = values.sha;
  const fleetUrl = values["fleet-url"].replace(/\/+$/, "");

  if (kind !== "bundle" && kind !== "image") {
    throw new Error("--kind must be 'bundle' or 'image'");
  }
  if (!board) throw new Error("--board is required");
  if (!Number.isInteger(build) || build < 1) throw new Error("--build must be a positive integer");
  if (!file) throw new Error("--file is required");
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("--sha (or GITHUB_SHA) must be a 40-char lowercase hex commit SHA");
  }
  return { kind, board, build, file, sha, fleetUrl };
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export async function mintGitHubOidcToken(audience) {
  const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    throw new Error("Missing ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  }
  const url = new URL(reqUrl);
  url.searchParams.set("audience", audience);
  const res = await fetch(url, {
    headers: { Authorization: `bearer ${reqToken}` },
  });
  if (!res.ok) {
    throw new Error(`Failed to mint GitHub OIDC token: HTTP ${res.status}`);
  }
  const data = await res.json();
  if (typeof data.value !== "string" || data.value.length === 0) {
    throw new Error("GitHub OIDC response missing token value");
  }
  return data.value;
}

function computePathname({ kind, board, build, sha, sha256 }) {
  const shortSha = sha.slice(0, 7);
  const shortHash = sha256.slice(0, 8);
  return kind === "bundle"
    ? `bundles/${board}/${build}-${shortSha}-${shortHash}.rugixb`
    : `images/${board}/${build}-${shortSha}-${shortHash}.img.xz`;
}

async function main() {
  const opts = parseCli();
  const [info, sha256] = await Promise.all([stat(opts.file), sha256File(opts.file)]);
  const pathname = computePathname({ ...opts, sha256 });
  const token = await mintGitHubOidcToken(opts.fleetUrl);

  const blob = await uploadPresigned(pathname, createReadStream(opts.file), {
    access: "private",
    multipart: true,
    handleUploadUrl: `${opts.fleetUrl}/api/ci/blob/upload`,
    clientPayload: JSON.stringify({
      kind: opts.kind,
      board: opts.board,
      build: opts.build,
      sha256,
    }),
    headers: {
      "x-vercel-trusted-oidc-idp-token": token,
      Authorization: `Bearer ${token}`,
    },
  });

  process.stdout.write(
    `${JSON.stringify({ pathname: blob.pathname, url: blob.url, sha256, size: info.size })}\n`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
