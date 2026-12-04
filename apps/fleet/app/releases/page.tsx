import { desc, eq } from "drizzle-orm";
import { devices, releases } from "@bac/fleet-db";
import { getFleetDb } from "../../src/lib/runtime";
import { setReleaseStatusAction, startRolloutAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function ReleasesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const db = getFleetDb();
  const [{ error }, allReleases, activeDevices] = await Promise.all([
    searchParams,
    db.select().from(releases).orderBy(desc(releases.build)),
    db
      .select({
        id: devices.id,
        label: devices.label,
        activeBuild: devices.activeBuild,
        channel: devices.channel,
        hold: devices.hold,
        pinnedBuild: devices.pinnedBuild,
      })
      .from(devices)
      .where(eq(devices.status, "active")),
  ]);

  const countByBuild = new Map<number, number>();
  for (const d of activeDevices) {
    if (d.activeBuild != null) {
      countByBuild.set(d.activeBuild, (countByBuild.get(d.activeBuild) ?? 0) + 1);
    }
  }

  const eligibleStableFirstBoxes = activeDevices.filter(
    (d) => d.channel === "stable" && !d.hold && d.pinnedBuild === null,
  );

  return (
    <>
      <div>
        <h1>Releases</h1>
        <p className="muted">
          Signed production builds registered by GitHub Actions (box-image.yml on main).
        </p>
      </div>

      {error && <div className="banner-error">{error}</div>}

      {allReleases.some((r) => r.status !== "bad") && (
        <section className="panel">
          <h2>Start rollout</h2>
          <form action={startRolloutAction} className="row">
            <select name="releaseBuild" required aria-label="Release">
              {allReleases
                .filter((r) => r.status !== "bad")
                .map((r) => (
                  <option key={r.build} value={r.build}>
                    b{r.build} — {r.version} ({r.status})
                  </option>
                ))}
            </select>
            <select name="channel" defaultValue="stable" aria-label="Channel">
              <option value="stable">stable</option>
              <option value="canary">canary</option>
            </select>
            <select name="firstDeviceId" defaultValue="" aria-label="Named first box">
              <option value="">first stage: 10% (no named box)</option>
              {eligibleStableFirstBoxes.map((d) => (
                <option key={d.id} value={d.id}>
                  first box: {d.label ?? d.id.slice(0, 8)} (stable)
                </option>
              ))}
            </select>
            <input
              type="number"
              name="soakHours"
              defaultValue={24}
              min={0}
              max={168}
              style={{ width: 90 }}
              aria-label="Soak hours"
            />
            <span className="muted">h soak</span>
            <label className="row" style={{ gap: 4 }}>
              <input type="checkbox" name="allowDowngrade" />
              <span className="muted">rollback (allow downgrade)</span>
            </label>
            <button type="submit" className="primary">
              Start rollout
            </button>
          </form>
        </section>
      )}

      <section className="panel">
        <h2>All builds ({allReleases.length})</h2>
        {allReleases.length === 0 ? (
          <p className="muted">No releases registered yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Build</th>
                <th>Commit / Board</th>
                <th>Floor / Size</th>
                <th>Signer expires</th>
                <th>Running</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {allReleases.map((r) => {
                const badgeClass =
                  r.status === "good"
                    ? "badge badge-green"
                    : r.status === "bad"
                      ? "badge badge-red"
                      : "badge";
                return (
                  <tr key={r.build}>
                    <td>
                      <strong>b{r.build}</strong>
                      <div className="mono muted">{r.version}</div>
                    </td>
                    <td className="mono">
                      <div>{r.commitSha.slice(0, 10)}</div>
                      <div className="muted">{r.board}</div>
                      {r.attestationUrl && (
                        <a href={r.attestationUrl} target="_blank" rel="noreferrer">
                          attestation ↗
                        </a>
                      )}
                    </td>
                    <td className="mono">
                      floor {r.floor}
                      <div className="muted">{(r.sizeBytes / 1e6).toFixed(1)} MB</div>
                    </td>
                    <td className="mono">{r.signerExpiresAt.toISOString().slice(0, 10)}</td>
                    <td>{countByBuild.get(r.build) ?? 0}</td>
                    <td>
                      <span className={badgeClass}>{r.status}</span>
                    </td>
                    <td>
                      <div className="row">
                        {r.status !== "good" && (
                          <form action={setReleaseStatusAction}>
                            <input type="hidden" name="build" value={r.build} />
                            <input type="hidden" name="status" value="good" />
                            <button type="submit">Mark good</button>
                          </form>
                        )}
                        {r.status !== "bad" && (
                          <form action={setReleaseStatusAction}>
                            <input type="hidden" name="build" value={r.build} />
                            <input type="hidden" name="status" value="bad" />
                            <button type="submit" className="danger">
                              Mark bad
                            </button>
                          </form>
                        )}
                        <a href={`/api/releases/${r.build}/image`} className="btn">
                          Download image
                        </a>
                      </div>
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
