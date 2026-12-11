import {
  deriveBoxStatus,
  summarizeReachability,
  type BoxMeasurements,
  type BoxMeta,
  type BoxRecord,
  type BoxViewData,
  type DnsLookupRecord,
  type IngestBatch,
  type IngestResult,
  type PingRecord,
  type ProvisionBoxInput,
  type ScanRecord,
} from "./model.ts";
import { ConflictError, type MeasurementsStore } from "./store.ts";

interface StoredBox {
  record: BoxRecord;
  scans: Map<string, ScanRecord>;
  pings: Map<string, PingRecord>;
  dnsLookups: Map<string, DnsLookupRecord>;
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
      pings: new Map(),
      dnsLookups: new Map(),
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

    let scansAccepted = 0;
    for (const scan of batch.scans) {
      if (!entry.scans.has(scan.started_at)) {
        entry.scans.set(scan.started_at, { ...scan });
        scansAccepted += 1;
      }
    }

    let pingsAccepted = 0;
    for (const ping of batch.pings) {
      const key = `${ping.boot_id}\0${ping.uptime}\0${ping.target}`;
      if (!entry.pings.has(key)) {
        entry.pings.set(key, { ...ping });
        pingsAccepted += 1;
      }
    }

    let dnsAccepted = 0;
    for (const dns of batch.dns_lookups) {
      const key = `${dns.boot_id}\0${dns.uptime}\0${dns.name}`;
      if (!entry.dnsLookups.has(key)) {
        entry.dnsLookups.set(key, { ...dns });
        dnsAccepted += 1;
      }
    }

    const nowIso = now.toISOString();
    if (!entry.record.last_seen_at || nowIso > entry.record.last_seen_at) {
      entry.record.last_seen_at = nowIso;
    }
    if (batch.app_version !== null) {
      entry.record.app_version = batch.app_version;
    }

    return {
      box_id: boxId,
      accepted: {
        scans: scansAccepted,
        pings: pingsAccepted,
        dns_lookups: dnsAccepted,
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
        reachability: summarizeReachability([], []),
      };
    }

    const cutoffMs = now.getTime() - days * DAY_MS;

    const scans = [...entry.scans.values()]
      .filter((s) => Date.parse(s.started_at) >= cutoffMs)
      .sort((a, b) => b.started_at.localeCompare(a.started_at))
      .slice(0, 500)
      .map((s) => ({ ...s }));

    // Include in-window rows plus only unsynchronized rows from boots active
    // in the window (so pre-NTP rounds can be reconstructed without pulling
    // months of historical synchronized rows).
    const recentBoots = new Set<string>();
    for (const p of entry.pings.values()) {
      if (Date.parse(p.at) >= cutoffMs) {
        recentBoots.add(p.boot_id);
      }
    }

    const pings = [...entry.pings.values()]
      .filter(
        (p) =>
          Date.parse(p.at) >= cutoffMs ||
          (!p.clock_synchronized && recentBoots.has(p.boot_id)),
      )
      .map((p) => ({ ...p }));

    const dnsLookups = [...entry.dnsLookups.values()]
      .filter(
        (d) =>
          Date.parse(d.at) >= cutoffMs ||
          (!d.clock_synchronized && recentBoots.has(d.boot_id)),
      )
      .map((d) => ({ ...d }));

    return {
      window_days: days,
      scans,
      reachability: summarizeReachability(pings, dnsLookups, cutoffMs),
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
