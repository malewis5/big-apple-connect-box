import fixture from "../../../box/testdata/ingest-v1.json" with { type: "json" };
import type { RoundRecord, ScanUpload } from "./model.ts";
import { parseIngestBatch } from "./validate.ts";

// The Go uploader checks its actual HTTP body against this same fixture.
export const upload = parseIngestBatch(fixture);

// Most report tests start with a healthy round and a scan four minutes earlier.
const [sample] = upload.rounds;
const [router] = sample.probes;
export const round: RoundRecord = {
  ...sample,
  at: "2026-12-10T12:04:00.000Z",
  uptime_us: (5 * 86400 + 300) * 1e6,
  network: {
    ...sample.network!,
    link_status: "ok",
    route_status: "ok",
    route_on_wired: true,
  },
  probes: [router, { ...router, target: "1.1.1.1" }],
  lookups: [sample.lookups[0]],
};
export const scan: ScanUpload = {
  ...upload.scans[0],
  uptime_us: round.uptime_us - 240e6,
  started_at: "2026-12-10T12:00:00.000Z",
  completed_at: "2026-12-10T12:00:31.000Z",
};
