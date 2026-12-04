import { desc, inArray } from "drizzle-orm";
import { devices, rollouts, updateAttempts, type RolloutStage } from "@bac/fleet-db";
import { getFleetDb } from "../../src/lib/runtime";
import { transitionRolloutAction } from "../actions";

export const dynamic = "force-dynamic";

function fmtStage(stage: RolloutStage | undefined): string {
  if (!stage) return "—";
  return "device_id" in stage ? `box ${stage.device_id.slice(0, 8)}` : `${stage.pct}%`;
}

export default async function RolloutsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const db = getFleetDb();
  const [{ error }, liveRollouts, recentRollouts, allAttempts, allDevices] = await Promise.all([
    searchParams,
    db
      .select()
      .from(rollouts)
      .where(inArray(rollouts.status, ["active", "paused", "halted"]))
      .orderBy(desc(rollouts.createdAt)),
    db.select().from(rollouts).orderBy(desc(rollouts.createdAt)).limit(50),
    db.select().from(updateAttempts).orderBy(desc(updateAttempts.updatedAt)).limit(300),
    db.select({ id: devices.id, label: devices.label }).from(devices),
  ]);

  const seenRollouts = new Set(liveRollouts.map((r) => r.id));
  const allRollouts = [
    ...liveRollouts,
    ...recentRollouts.filter((r) => !seenRollouts.has(r.id)),
  ];

  const labelById = new Map(allDevices.map((d) => [d.id, d.label ?? d.id.slice(0, 8)]));
  const attemptsByRollout = new Map<string, (typeof allAttempts)[number][]>();
  for (const a of allAttempts) {
    if (!a.rolloutId) continue;
    const list = attemptsByRollout.get(a.rolloutId) ?? [];
    list.push(a);
    attemptsByRollout.set(a.rolloutId, list);
  }

  return (
    <>
      <div>
        <h1>Rollouts</h1>
        <p className="muted">
          Staged rollouts per channel. Pause, resume, or abort any live rollout here.
        </p>
      </div>

      {error && <div className="banner-error">{error}</div>}

      {allRollouts.length === 0 ? (
        <section className="panel">
          <p className="muted">No rollouts yet. Start one from the Releases page.</p>
        </section>
      ) : (
        allRollouts.map((ro) => {
          const attempts = attemptsByRollout.get(ro.id) ?? [];
          const badgeClass =
            ro.status === "completed" || ro.status === "active"
              ? "badge badge-green"
              : ro.status === "paused"
                ? "badge badge-amber"
                : ro.status === "halted"
                  ? "badge badge-red"
                  : "badge";
          return (
            <section className="panel" key={ro.id}>
              <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
                <div>
                  <strong>
                    {ro.channel} → b{ro.releaseBuild}
                    {ro.allowDowngrade ? " (rollback)" : ""}
                  </strong>{" "}
                  <span className={badgeClass}>{ro.status}</span>
                  <div className="mono muted">
                    {ro.id} · stage {ro.currentStage + 1}/{ro.stages.length} (
                    {fmtStage(ro.stages[ro.currentStage])}) · soak {ro.soakHours}h
                    {ro.haltReason ? ` · reason: ${ro.haltReason}` : ""}
                  </div>
                </div>
                <div className="row">
                  {ro.status === "active" && (
                    <form action={transitionRolloutAction}>
                      <input type="hidden" name="rolloutId" value={ro.id} />
                      <input type="hidden" name="transition" value="pause" />
                      <button type="submit">Pause</button>
                    </form>
                  )}
                  {(ro.status === "paused" || ro.status === "halted") && (
                    <form action={transitionRolloutAction}>
                      <input type="hidden" name="rolloutId" value={ro.id} />
                      <input type="hidden" name="transition" value="resume" />
                      <button type="submit" className="primary">
                        Resume
                      </button>
                    </form>
                  )}
                  {(ro.status === "active" || ro.status === "paused" || ro.status === "halted") && (
                    <form action={transitionRolloutAction}>
                      <input type="hidden" name="rolloutId" value={ro.id} />
                      <input type="hidden" name="transition" value="abort" />
                      <button type="submit" className="danger">
                        Abort
                      </button>
                    </form>
                  )}
                </div>
              </div>

              {attempts.length === 0 ? (
                <p className="muted">No boxes offered yet.</p>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Box</th>
                      <th>Attempt</th>
                      <th>State</th>
                      <th>Reason</th>
                      <th>Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {attempts.map((a) => (
                      <tr key={a.id}>
                        <td>{labelById.get(a.deviceId) ?? a.deviceId.slice(0, 8)}</td>
                        <td className="mono">{a.id}</td>
                        <td className="mono">{a.state}</td>
                        <td className="mono muted">{a.reason ?? "—"}</td>
                        <td className="mono muted">{a.updatedAt.toISOString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          );
        })
      )}
    </>
  );
}
