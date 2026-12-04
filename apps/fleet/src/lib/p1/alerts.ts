import { and, desc, eq } from "drizzle-orm";
import {
  alertState,
  channels,
  devices,
  releases,
  rollouts,
  type AnyFleetDb,
} from "@bac/fleet-db";

export const OFFLINE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const LOW_DISK_THRESHOLD_BYTES = 512 * 1024 * 1024;
export const UNDER_VOLTAGE_MASK = 0x1 | 0x10000;
export const SIGNER_EXPIRY_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
export const NO_BUILD_THRESHOLD_MS = 14 * 24 * 60 * 60 * 1000;
export const KEPT_STABLE_RELEASES = 3;

const RESEND_API_URL = "https://api.resend.com/emails";

export interface AlertEmail {
  subject: string;
  text: string;
}

export type AlertEmailSender = (email: AlertEmail) => Promise<void>;

export interface ResendEmailConfig {
  apiKey: string;
  from: string;
  to: string | string[];
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface EvaluateAlertsOptions {
  nowMs?: number;
  sendEmail: AlertEmailSender;
}

export interface AlertEvaluationFailure {
  key: string;
  transition: "trigger" | "recover";
  error: string;
}

export interface AlertEvaluationResult {
  triggered: string[];
  recovered: string[];
  active: string[];
  failed: AlertEvaluationFailure[];
}

interface ActiveAlert {
  subject: string;
  text: string;
}

export function createResendEmailSender(config: ResendEmailConfig): AlertEmailSender {
  const apiKey = config.apiKey.trim();
  const from = config.from.trim();
  const to = (Array.isArray(config.to) ? config.to : [config.to])
    .map((addr) => addr.trim())
    .filter(Boolean);

  if (!apiKey) throw new Error("Resend apiKey is required");
  if (!from) throw new Error("Resend from address is required");
  if (to.length === 0) throw new Error("Resend to address is required");

  const apiUrl = config.apiUrl ?? RESEND_API_URL;
  const fetchImpl = config.fetchImpl ?? fetch;

  return async (email: AlertEmail): Promise<void> => {
    const res = await fetchImpl(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to,
        subject: email.subject,
        text: email.text,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).trim();
      } catch {
        // Ignore body read failures on error responses.
      }
      throw new Error(
        `Resend API error (${res.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`,
      );
    }
  };
}

function deviceName(device: { id: string; label: string | null }): string {
  return device.label ? `${device.label} (${device.id.slice(0, 8)})` : device.id;
}

function readHealthNumber(
  health: Record<string, unknown> | null,
  field: string,
): number | null {
  if (!health || typeof health !== "object") return null;
  const value = health[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function evaluateAlerts(
  db: AnyFleetDb,
  options: EvaluateAlertsOptions,
): Promise<AlertEvaluationResult> {
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const { sendEmail } = options;

  const [
    activeDevices,
    haltedRollouts,
    completedStableRollouts,
    allReleases,
    [stableChannel],
    existingStates,
  ] = await Promise.all([
    db
      .select({
        id: devices.id,
        label: devices.label,
        channel: devices.channel,
        health: devices.health,
        lastSeenAt: devices.lastSeenAt,
        createdAt: devices.createdAt,
      })
      .from(devices)
      .where(eq(devices.status, "active")),
    db
      .select({
        id: rollouts.id,
        channel: rollouts.channel,
        releaseBuild: rollouts.releaseBuild,
        haltReason: rollouts.haltReason,
      })
      .from(rollouts)
      .where(eq(rollouts.status, "halted")),
    db
      .select({ releaseBuild: rollouts.releaseBuild })
      .from(rollouts)
      .where(and(eq(rollouts.channel, "stable"), eq(rollouts.status, "completed"))),
    db
      .select({
        build: releases.build,
        version: releases.version,
        signerSubject: releases.signerSubject,
        signerExpiresAt: releases.signerExpiresAt,
        status: releases.status,
        createdAt: releases.createdAt,
      })
      .from(releases)
      .orderBy(desc(releases.build)),
    db
      .select({ currentBuild: channels.currentBuild })
      .from(channels)
      .where(eq(channels.name, "stable"))
      .limit(1),
    db.select().from(alertState),
  ]);

  const currentAlerts = new Map<string, ActiveAlert>();

  // 1-3. Active device conditions: offline >24h, low disk, under-voltage.
  for (const device of activeDevices) {
    const name = deviceName(device);

    const referenceTime = device.lastSeenAt ?? device.createdAt;
    const silentMs = nowMs - referenceTime.getTime();
    if (silentMs > OFFLINE_THRESHOLD_MS) {
      const hours = Math.floor(silentMs / (60 * 60 * 1000));
      currentAlerts.set(`device_offline:${device.id}`, {
        subject: `[Fleet Alert] Device offline >24h: ${name}`,
        text: [
          `Device ${name} on channel "${device.channel}" has been offline for ~${hours}h.`,
          device.lastSeenAt
            ? `Last seen at: ${device.lastSeenAt.toISOString()}`
            : `Never checked in; created at: ${device.createdAt.toISOString()}`,
        ].join("\n"),
      });
    }

    const dataFreeBytes = readHealthNumber(device.health, "data_free_bytes");
    if (dataFreeBytes !== null && dataFreeBytes < LOW_DISK_THRESHOLD_BYTES) {
      const freeMiB = (dataFreeBytes / (1024 * 1024)).toFixed(1);
      currentAlerts.set(`device_low_disk:${device.id}`, {
        subject: `[Fleet Alert] Low disk on ${name}`,
        text: [
          `Device ${name} on channel "${device.channel}" reports low disk space.`,
          `data_free_bytes: ${dataFreeBytes} (${freeMiB} MiB, threshold: 512 MiB).`,
        ].join("\n"),
      });
    }

    const throttledFlags = readHealthNumber(device.health, "throttled_flags");
    if (throttledFlags !== null && (throttledFlags & UNDER_VOLTAGE_MASK) !== 0) {
      currentAlerts.set(`device_under_voltage:${device.id}`, {
        subject: `[Fleet Alert] Under-voltage detected on ${name}`,
        text: [
          `Device ${name} on channel "${device.channel}" reports under-voltage flags.`,
          `throttled_flags: 0x${(throttledFlags >>> 0).toString(16)}`,
        ].join("\n"),
      });
    }
  }

  // 4. Halted rollouts.
  for (const rollout of haltedRollouts) {
    currentAlerts.set(`rollout_halted:${rollout.id}`, {
      subject: `[Fleet Alert] Rollout halted: ${rollout.id} (${rollout.channel})`,
      text: [
        `Rollout ${rollout.id} for channel "${rollout.channel}" (build ${rollout.releaseBuild}) is halted.`,
        `Reason: ${rollout.haltReason ?? "unspecified"}`,
      ].join("\n"),
    });
  }

  // 5. Signer expiring within 60 days on the latest release or any kept stable release
  //    (matching retention.ts: current stable build + last 3 completed stable rollouts,
  //    plus manually marked `good` releases).
  const checkedReleases = new Map<number, (typeof allReleases)[number]>();
  const latestRelease = allReleases[0];
  if (latestRelease) {
    checkedReleases.set(latestRelease.build, latestRelease);
  }
  if (stableChannel?.currentBuild != null) {
    const currentStable = allReleases.find((r) => r.build === stableChannel.currentBuild);
    if (currentStable) {
      checkedReleases.set(currentStable.build, currentStable);
    }
  }
  const stableHistoryBuilds = new Set<number>(
    completedStableRollouts.map((r) => r.releaseBuild),
  );
  if (stableChannel?.currentBuild != null) {
    stableHistoryBuilds.add(stableChannel.currentBuild);
  }
  let keptStableCount = 0;
  for (const rel of allReleases) {
    if (stableHistoryBuilds.has(rel.build)) {
      checkedReleases.set(rel.build, rel);
      keptStableCount += 1;
      if (keptStableCount >= KEPT_STABLE_RELEASES) break;
    }
  }
  let goodCount = 0;
  for (const rel of allReleases) {
    if (rel.status === "good") {
      checkedReleases.set(rel.build, rel);
      goodCount += 1;
      if (goodCount >= KEPT_STABLE_RELEASES) break;
    }
  }

  for (const rel of checkedReleases.values()) {
    const remainingMs = rel.signerExpiresAt.getTime() - nowMs;
    if (remainingMs <= SIGNER_EXPIRY_WINDOW_MS) {
      const remainingDays = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
      currentAlerts.set(`signer_expiring:${rel.build}`, {
        subject: `[Fleet Alert] Signer expiring soon for build ${rel.build} (${rel.version})`,
        text: [
          `Release build ${rel.build} (${rel.version}) signer "${rel.signerSubject}" expires at ${rel.signerExpiresAt.toISOString()}.`,
          remainingDays <= 0
            ? `Signer is already expired (${remainingDays} days remaining).`
            : `Approximately ${remainingDays} day(s) remaining (threshold: 60 days).`,
        ].join("\n"),
      });
    }
  }

  // 6. No new build in 14 days (if at least one release exists).
  if (allReleases.length > 0) {
    let latestCreatedAt = allReleases[0]!.createdAt;
    for (const rel of allReleases) {
      if (rel.createdAt.getTime() > latestCreatedAt.getTime()) {
        latestCreatedAt = rel.createdAt;
      }
    }
    const ageMs = nowMs - latestCreatedAt.getTime();
    if (ageMs > NO_BUILD_THRESHOLD_MS) {
      const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
      currentAlerts.set("no_recent_build", {
        subject: `[Fleet Alert] No new release build in ${days} days`,
        text: [
          `No new release build has been published in ${days} days (threshold: 14 days).`,
          `Latest build created at: ${latestCreatedAt.toISOString()}`,
        ].join("\n"),
      });
    }
  }

  const existingByKey = new Map(existingStates.map((row) => [row.key, row]));
  const triggered: string[] = [];
  const recovered: string[] = [];
  const failed: AlertEvaluationFailure[] = [];

  // Process false -> true transitions.
  const sortedActiveKeys = [...currentAlerts.keys()].sort();
  for (const key of sortedActiveKeys) {
    const prev = existingByKey.get(key);
    if (prev?.active) continue;

    const alert = currentAlerts.get(key)!;
    try {
      await sendEmail({ subject: alert.subject, text: alert.text });
    } catch (err) {
      failed.push({ key, transition: "trigger", error: formatError(err) });
      continue;
    }

    await db
      .insert(alertState)
      .values({ key, active: true, lastNotifiedAt: now })
      .onConflictDoUpdate({
        target: alertState.key,
        set: { active: true, lastNotifiedAt: now },
      });
    triggered.push(key);
  }

  // Process true -> false transitions (recovery).
  const sortedExistingKeys = [...existingByKey.keys()].sort();
  for (const key of sortedExistingKeys) {
    const prev = existingByKey.get(key)!;
    if (!prev.active || currentAlerts.has(key)) continue;

    try {
      await sendEmail({
        subject: `[Fleet Resolved] ${key}`,
        text: `Alert "${key}" has recovered as of ${now.toISOString()}.`,
      });
    } catch (err) {
      failed.push({ key, transition: "recover", error: formatError(err) });
      continue;
    }

    await db
      .update(alertState)
      .set({ active: false, lastNotifiedAt: now })
      .where(eq(alertState.key, key));
    recovered.push(key);
  }

  return {
    triggered,
    recovered,
    active: sortedActiveKeys,
    failed,
  };
}
