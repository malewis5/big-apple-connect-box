import {
  deriveBoxStatus,
  summarizeReachability,
  type BoxMeasurements,
  type BoxMeta,
  type BoxRecord,
  type BoxViewData,
  type RoundRecord,
  type ScanUpload,
  type IngestBatch,
  type IngestResult,
  type ProvisionBoxInput,
  type ScanRecord,
} from "./model.ts";
import { ConflictError, type MeasurementsStore, type UploadPolicy } from "./store.ts";

interface StoredBox {
  record: BoxRecord;
  uploadSince: string | null;
  scans: Map<string, ScanUpload>;
  rounds: Map<string, RoundRecord>;
}

function insert<T extends RoundRecord | ScanUpload>(
  rows: T[],
  table: Map<string, T>,
) {
  const before = table.size;
  for (const row of rows) {
    const key = `${row.boot_id}:${row.uptime_us}`;
    if (!table.has(key)) table.set(key, structuredClone(row));
  }
  return table.size - before;
}

// Keep diagnostic evidence out of the resident-facing scan projection.
function summary(s: ScanUpload): ScanRecord {
  return {
    started_at: s.started_at,
    completed_at: s.completed_at,
    passed: s.passed,
    version: s.version,
    download_throughput: s.download_throughput,
    download_latency: s.download_latency,
    download_retransmission: s.download_retransmission,
    upload_throughput: s.upload_throughput,
    upload_latency: s.upload_latency,
    link_type: s.link_type,
    link_speed_mbps: s.link_speed_mbps,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class MemoryMeasurementsStore implements MeasurementsStore {
  private readonly boxes = new Map<string, StoredBox>();
  private readonly byIngestHash = new Map<string, string>();
  private readonly byViewHash = new Map<string, string>();

  async provisionBox(
    input: ProvisionBoxInput,
    now: Date = new Date(),
  ): Promise<BoxRecord> {
    const existing = this.boxes.get(input.box_id)?.record;
    if (existing && input.claim_key_hash && existing.claim_key_hash === input.claim_key_hash &&
        existing.ingest_token_hash === input.ingest_token_hash && existing.development === input.development &&
        existing.isp === input.isp) return { ...existing };
    if (input.claim_key_hash && Array.from(this.boxes.values()).some(b => b.record.claim_key_hash === input.claim_key_hash)) {
      throw new ConflictError("Claim key already registered");
    }
    if (this.boxes.has(input.box_id)) {
      throw new ConflictError(`box_id "${input.box_id}" is already registered`);
    }
    if (this.byIngestHash.has(input.ingest_token_hash)) {
      throw new ConflictError("ingest_token_hash is already registered");
    }
    if (input.view_token_hash && this.byViewHash.has(input.view_token_hash)) {
      throw new ConflictError("view_token_hash is already registered");
    }

    const record: BoxRecord = {
      box_id: input.box_id,
      ingest_token_hash: input.ingest_token_hash,
      view_token_hash: input.view_token_hash,
      claim_key_hash: input.claim_key_hash,
      development: input.development,
      isp: input.isp,
      app_version: null,
      created_at: now.toISOString(),
      last_seen_at: null,
    };

    this.boxes.set(input.box_id, {
      record,
      uploadSince: null,
      scans: new Map(),
      rounds: new Map(),
    });
    this.byIngestHash.set(input.ingest_token_hash, input.box_id);
    if (input.view_token_hash) this.byViewHash.set(input.view_token_hash, input.box_id);

    return { ...record };
  }

  // The in-memory test store has no auth database. Simulate a verified claim.
  claim(boxId: string, since: Date) {
    const box = this.boxes.get(boxId);
    if (!box?.record.claim_key_hash || box.record.view_token_hash) throw new Error("Not claimable");
    box.uploadSince = since.toISOString();
  }

  async uploadPolicy(ingestTokenHash: string): Promise<UploadPolicy | null> {
    const id = this.byIngestHash.get(ingestTokenHash);
    const box = id && this.boxes.get(id);
    return box ? { upload_since: box.uploadSince } : null;
  }

  async ingestByTokenHash(ingestTokenHash: string, batch: IngestBatch, now = new Date()) {
    const id = this.byIngestHash.get(ingestTokenHash);
    const entry = id && this.boxes.get(id);
    if (!entry || !entry.uploadSince) return null;
    const since = entry.uploadSince;
    if (batch.rounds.some(r => !r.clock_synchronized || r.at < since) ||
        batch.scans.some(s => !s.clock_synchronized || s.started_at < since)) return null;
    return this.write(entry, batch, now);
  }

  async seedReport(boxId: string, viewHash: string, batch: IngestBatch, now: Date) {
    const entry = this.boxes.get(boxId);
    if (!entry || entry.record.view_token_hash !== viewHash) throw new Error("Missing synthetic report");
    return this.write(entry, batch, now);
  }

  private write(entry: StoredBox, batch: IngestBatch, now: Date): IngestResult {
    const nowIso = now.toISOString();
    if (!entry.record.last_seen_at || nowIso > entry.record.last_seen_at) {
      entry.record.last_seen_at = nowIso;
    }
    entry.record.app_version = batch.app_version;
    return {
      schema: 1,
      box_id: entry.record.box_id,
      accepted: {
        rounds: insert(batch.rounds, entry.rounds),
        scans: insert(batch.scans, entry.scans),
      },
    };
  }

  async getBoxMetaByTokenHash(
    viewTokenHash: string,
    now: Date = new Date(),
  ): Promise<BoxMeta | null> {
    const boxId = this.byViewHash.get(viewTokenHash);
    if (!boxId) return null;
    const entry = this.boxes.get(boxId);
    if (!entry) return null;

    return {
      box_id: entry.record.box_id,
      status: deriveBoxStatus(entry.record.last_seen_at, now),
      development: entry.record.development,
      isp: entry.record.isp,
      app_version: entry.record.app_version,
      last_seen_at: entry.record.last_seen_at,
    };
  }

  async getBoxMeasurements(
    boxId: string,
    days: number,
    now: Date = new Date(),
  ): Promise<BoxMeasurements> {
    const entry = this.boxes.get(boxId);
    if (!entry) {
      return {
        window_days: days,
        scans: [],
        reachability: summarizeReachability([]),
      };
    }

    const cutoffMs = now.getTime() - days * DAY_MS;

    const scans = [...entry.scans.values()]
      .filter(
        (s) =>
          Date.parse(s.started_at) >= cutoffMs &&
          Date.parse(s.started_at) <= now.getTime(),
      )
      .sort((a, b) => b.started_at.localeCompare(a.started_at))
      .map(summary);
    return {
      window_days: days,
      scans,
      reachability: summarizeReachability(
        entry.rounds.values(),
        cutoffMs,
        now.getTime(),
      ),
    };
  }

  async getBoxViewByTokenHash(
    viewTokenHash: string,
    days: number,
    now: Date = new Date(),
  ): Promise<BoxViewData | null> {
    const meta = await this.getBoxMetaByTokenHash(viewTokenHash, now);
    if (!meta) return null;
    const measurements = await this.getBoxMeasurements(meta.box_id, days, now);
    return { ...meta, ...measurements };
  }

  async deleteBoxByViewTokenHash(viewTokenHash: string): Promise<boolean> {
    const boxId = this.byViewHash.get(viewTokenHash);
    if (!boxId) return false;
    const entry = this.boxes.get(boxId);
    if (!entry) return false;

    this.boxes.delete(boxId);
    this.byIngestHash.delete(entry.record.ingest_token_hash);
    this.byViewHash.delete(viewTokenHash);
    return true;
  }
}
