import { desc } from "drizzle-orm";
import { channels, devices, releases, updateAttempts } from "@bac/fleet-db";
import { formatFingerprint } from "@bac/fleet-protocol";
import { getFleetDb } from "../src/lib/runtime";
import {
  approveDeviceAction,
  closeEnrollmentAction,
  openEnrollmentAction,
  reactivateDeviceAction,
  rejectDeviceAction,
  retireDeviceAction,
  updateDeviceAction,
} from "./actions";

export const dynamic = "force-dynamic";

const ONLINE_MS = 45 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;

function presence(lastSeenAt: Date | null, nowMs: number): "online" | "stale" | "offline" {
  if (!lastSeenAt) return "offline";
  const age = nowMs - lastSeenAt.getTime();
  if (age <= ONLINE_MS) return "online";
  if (age <= STALE_MS) return "stale";
  return "offline";
}

function fmtRelative(d: Date | null, nowMs: number): string {
  if (!d) return "never";
  const mins = Math.max(0, Math.round((nowMs - d.getTime()) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function fmtHealth(health: Record<string, unknown> | null): string {
  if (!health) return "—";
  const parts: string[] = [];
  if (typeof health.cpu_temp_millic === "number") {
    parts.push(`${(health.cpu_temp_millic / 1000).toFixed(1)}°C`);
  }
  if (typeof health.data_free_bytes === "number") {
    parts.push(`${(health.data_free_bytes / 1e9).toFixed(1)} GB free`);
  }
  if (typeof health.throttled_flags === "number" && health.throttled_flags !== 0) {
    parts.push(`throttled=0x${health.throttled_flags.toString(16)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "ok";
}

async function loadFleetData() {
  const db = getFleetDb();
  const nowMs = Date.now();
  const [allDevices, allChannels, allReleases, recentAttempts] = await Promise.all([
    db.select().from(devices).orderBy(desc(devices.createdAt)),
    db.select().from(channels),
    db
      .select({ build: releases.build, version: releases.version })
      .from(releases)
      .orderBy(desc(releases.build)),
    db.select().from(updateAttempts).orderBy(desc(updateAttempts.updatedAt)).limit(200),
  ]);
  return { nowMs, allDevices, allChannels, allReleases, recentAttempts };
}

export default async function FleetPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const [{ error }, { nowMs, allDevices, allChannels, allReleases, recentAttempts }] =
    await Promise.all([searchParams, loadFleetData()]);

  const canary = allChannels.find((c) => c.name === "canary");
  const enrollmentOpen =
    canary?.enrollmentOpenUntil != null && canary.enrollmentOpenUntil.getTime() > nowMs;

  const pending = allDevices.filter((d) => d.status === "pending");
  const active = allDevices.filter((d) => d.status === "active");
  const retired = allDevices.filter((d) => d.status === "retired");

  let onlineCount = 0;
  let staleCount = 0;
  let offlineCount = 0;
  for (const d of active) {
    const p = presence(d.lastSeenAt, nowMs);
    if (p === "online") onlineCount += 1;
    else if (p === "stale") staleCount += 1;
    else offlineCount += 1;
  }

  const latestAttemptByDevice = new Map<string, (typeof recentAttempts)[number]>();
  for (const a of recentAttempts) {
    if (!latestAttemptByDevice.has(a.deviceId)) {
      latestAttemptByDevice.set(a.deviceId, a);
    }
  }

  return (
    <>
      <div>
        <h1>Fleet</h1>
        <p className="muted">
          Online = check-in within 45m, stale = within 24h, offline = beyond 24h (often home
          internet outage or unplugged box).
        </p>
      </div>

      {error && <div className="banner-error">{error}</div>}

      <section className="cards">
        <div className="card">
          <div className="muted">Online</div>
          <div className="card-value">{onlineCount}</div>
        </div>
        <div className="card">
          <div className="muted">Stale</div>
          <div className="card-value">{staleCount}</div>
        </div>
        <div className="card">
          <div className="muted">Offline</div>
          <div className="card-value">{offlineCount}</div>
        </div>
        <div className="card">
          <div className="muted">Pending approval</div>
          <div className="card-value">{pending.length}</div>
        </div>
      </section>

      <section className="panel row" style={{ justifyContent: "space-between" }}>
        <div>
          <strong>Enrollment window (canary)</strong>
          <div className="muted">
            {enrollmentOpen && canary?.enrollmentOpenUntil
              ? `Open until ${canary.enrollmentOpenUntil.toISOString()} (accepts 1 box)`
              : "Closed — boxes cannot enroll until you open a 10-minute window."}
          </div>
        </div>
        <div className="row">
          <form action={openEnrollmentAction}>
            <button type="submit" className="primary">
              Open 10-min enrollment
            </button>
          </form>
          {enrollmentOpen && (
            <form action={closeEnrollmentAction}>
              <button type="submit">Close window</button>
            </form>
          )}
        </div>
      </section>

      {pending.length > 0 && (
        <section className="panel">
          <h2>Pending boxes</h2>
          <table>
            <thead>
              <tr>
                <th>Fingerprint</th>
                <th>Initial build</th>
                <th>Enrolled</th>
                <th>Approve / Reject</th>
              </tr>
            </thead>
            <tbody>
              {pending.map((d) => (
                <tr key={d.id}>
                  <td className="mono">{formatFingerprint(d.id)}</td>
                  <td>{d.activeBuild ?? "—"}</td>
                  <td>{fmtRelative(d.createdAt, nowMs)}</td>
                  <td>
                    <div className="row">
                      <form action={approveDeviceAction} className="row">
                        <input type="hidden" name="deviceId" value={d.id} />
                        <input
                          name="label"
                          placeholder="BX-014"
                          required
                          pattern="[A-Za-z0-9._-]{1,32}"
                          size={10}
                        />
                        <button type="submit" className="primary">
                          Approve
                        </button>
                      </form>
                      <form action={rejectDeviceAction}>
                        <input type="hidden" name="deviceId" value={d.id} />
                        <button type="submit" className="danger">
                          Reject
                        </button>
                      </form>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="panel">
        <h2>
          Boxes ({active.length} active{retired.length > 0 ? `, ${retired.length} retired` : ""})
        </h2>
        {active.length === 0 && retired.length === 0 ? (
          <p className="muted">No approved boxes yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Box</th>
                <th>Status</th>
                <th>Build / Slot / Floor</th>
                <th>Last seen &amp; Health</th>
                <th>Latest attempt</th>
                <th>Controls</th>
              </tr>
            </thead>
            <tbody>
              {[...active, ...retired].map((d) => {
                const p = d.status === "retired" ? "retired" : presence(d.lastSeenAt, nowMs);
                const badgeClass =
                  p === "online"
                    ? "badge badge-green"
                    : p === "stale"
                      ? "badge badge-amber"
                      : "badge badge-red";
                const attempt = latestAttemptByDevice.get(d.id);
                return (
                  <tr key={d.id}>
                    <td>
                      <strong>{d.label ?? "(unlabeled)"}</strong>
                      <div className="mono muted">{formatFingerprint(d.id)}</div>
                    </td>
                    <td>
                      <span className={badgeClass}>{p}</span>
                      {d.hold && <div className="muted">hold</div>}
                    </td>
                    <td className="mono">
                      b{d.activeBuild ?? "?"} / {d.activeSlot ?? "?"} / floor {d.committedFloor}
                    </td>
                    <td>
                      <div>{fmtRelative(d.lastSeenAt, nowMs)}</div>
                      <div className="muted">{fmtHealth(d.health)}</div>
                    </td>
                    <td className="mono">
                      {attempt
                        ? `b${attempt.releaseBuild}: ${attempt.state}${attempt.reason ? ` (${attempt.reason})` : ""}`
                        : "—"}
                    </td>
                    <td>
                      {d.status === "active" ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <form action={updateDeviceAction} className="row">
                            <input type="hidden" name="deviceId" value={d.id} />
                            <input
                              name="label"
                              defaultValue={d.label ?? ""}
                              size={8}
                              aria-label="Label"
                            />
                            <select name="channel" defaultValue={d.channel} aria-label="Channel">
                              <option value="canary">canary</option>
                              <option value="stable">stable</option>
                            </select>
                            <select
                              name="pinnedBuild"
                              defaultValue={d.pinnedBuild?.toString() ?? ""}
                              aria-label="Pin build"
                            >
                              <option value="">no pin</option>
                              {allReleases.map((r) => (
                                <option key={r.build} value={r.build}>
                                  pin b{r.build}
                                </option>
                              ))}
                            </select>
                            <label className="row" style={{ gap: 4 }}>
                              <input type="checkbox" name="hold" defaultChecked={d.hold} />
                              <span className="muted">hold</span>
                            </label>
                            <button type="submit">Save</button>
                          </form>
                          <form action={retireDeviceAction} className="row">
                            <input type="hidden" name="deviceId" value={d.id} />
                            <input type="hidden" name="expectedLabel" value={d.label ?? ""} />
                            <input
                              name="confirmLabel"
                              placeholder={`type ${d.label ?? "confirm"}`}
                              size={10}
                              required={Boolean(d.label)}
                              aria-label="Confirm label to retire"
                            />
                            <button type="submit" className="danger">
                              Retire
                            </button>
                          </form>
                        </div>
                      ) : (
                        <form action={reactivateDeviceAction}>
                          <input type="hidden" name="deviceId" value={d.id} />
                          <button type="submit">Reactivate</button>
                        </form>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
