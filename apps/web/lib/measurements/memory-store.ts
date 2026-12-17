import {
  deriveBoxStatus,
  summarizeReachability,
  type BoxMeasurements,
  type BoxMeta,
  type BoxRecord,
  type BoxViewData,
  aggregateRound,
  type RoundRecord,
  type ScanUpload,
  type IngestBatch,
  type IngestResult,
  type ProvisionBoxInput,
  type ScanRecord,
} from "./model.ts";
import { ConflictError, type MeasurementsStore } from "./store.ts";

interface StoredBox {
  record: BoxRecord;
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
    if (this.boxes.has(input.box_id)) {
      throw new ConflictError(`box_id "${input.box_id}" is already registered`);
    }
    if (this.byIngestHash.has(input.ingest_token_hash)) {
      throw new ConflictError("ingest_token_hash is already registered");
    }
    if (this.byViewHash.has(input.view_token_hash)) {
      throw new ConflictError("view_token_hash is already registered");
    }

    const record: BoxRecord = {
      box_id: input.box_id,
      ingest_token_hash: input.ingest_token_hash,
      view_token_hash: input.view_token_hash,
      development: input.development,
      isp: input.isp,
      app_version: null,
      created_at: now.toISOString(),
      last_seen_at: null,
    };

    this.boxes.set(input.box_id, {
      record,
      scans: new Map(),
      rounds: new Map(),
    });
    this.byIngestHash.set(input.ingest_token_hash, input.box_id);
    this.byViewHash.set(input.view_token_hash, input.box_id);

    return { ...record };
  }

  async hasIngestTokenHash(ingestTokenHash: string): Promise<boolean> {
    return this.byIngestHash.has(ingestTokenHash);
  }

  async ingestByTokenHash(
    ingestTokenHash: string,
    batch: IngestBatch,
    now: Date = new Date(),
  ): Promise<IngestResult | null> {
    const boxId = this.byIngestHash.get(ingestTokenHash);
    if (!boxId) return null;
    const entry = this.boxes.get(boxId);
    if (!entry) return null;

    const nowIso = now.toISOString();
    if (!entry.record.last_seen_at || nowIso > entry.record.last_seen_at) {
      entry.record.last_seen_at = nowIso;
    }
    entry.record.app_version = batch.app_version;
    return {
      schema: 1,
      box_id: boxId,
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
    const rounds = [...entry.rounds.values()].map(aggregateRound);
    return {
      window_days: days,
      scans,
      reachability: summarizeReachability(rounds, cutoffMs, now.getTime()),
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
    this.byViewHash.delete(entry.record.view_token_hash);
    return true;
  }
}
