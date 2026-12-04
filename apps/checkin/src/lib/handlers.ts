import { and, eq, inArray, lt, sql } from "drizzle-orm";
import {
  channels,
  devices,
  updateAttempts,
  type AnyFleetDb,
} from "@bac/fleet-db";
import {
  clampCheckinIntervalS,
  CONTENT_TYPE_JOSE,
  MAX_BODY_BYTES,
  peekCheckinKid,
  ProtocolError,
  verifyCheckinJws,
  verifyEnrollJws,
} from "@bac/fleet-protocol";
import { OPEN_ATTEMPT_STATES, selectOffer, type SignBundleUrl } from "./offer";

const PENDING_RETRY_AFTER_S = 30;

export interface CheckinFlags {
  otaPaused: boolean;
  checkinIntervalS: number;
}

export interface CheckinDeps {
  db: AnyFleetDb;
  signBundleUrl: SignBundleUrl;
  getFlags: () => Promise<CheckinFlags>;
  nowMs?: () => number;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function mapProtocolError(err: ProtocolError): Response {
  switch (err.code) {
    case "BODY_TOO_LARGE":
      return jsonResponse({ error: err.code }, 413);
    case "INVALID_SIGNATURE":
    case "KID_MISMATCH":
    case "CLOCK_SKEW":
    case "PATH_MISMATCH":
      return jsonResponse({ error: err.code }, 401);
    case "REPLAY":
      return jsonResponse({ error: err.code }, 409);
    default:
      return jsonResponse({ error: err.code }, 400);
  }
}

async function readJoseBody(
  req: Request,
): Promise<{ ok: true; body: string } | { ok: false; response: Response }> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.startsWith(CONTENT_TYPE_JOSE)) {
    return {
      ok: false,
      response: jsonResponse({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415),
    };
  }
  const contentLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { ok: false, response: jsonResponse({ error: "BODY_TOO_LARGE" }, 413) };
  }
  const body = await req.text();
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    return { ok: false, response: jsonResponse({ error: "BODY_TOO_LARGE" }, 413) };
  }
  return { ok: true, body };
}

export async function handleEnroll(req: Request, deps: CheckinDeps): Promise<Response> {
  const read = await readJoseBody(req);
  if (!read.ok) return read.response;

  const nowMs = deps.nowMs?.() ?? Date.now();
  let verified: Awaited<ReturnType<typeof verifyEnrollJws>>;
  try {
    verified = await verifyEnrollJws(read.body, { nowMs });
  } catch (err) {
    if (err instanceof ProtocolError) return mapProtocolError(err);
    throw err;
  }

  const { deviceId, fingerprint, payload } = verified;
  const [existing] = await deps.db
    .select({ id: devices.id, status: devices.status })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (existing) {
    if (existing.status === "retired") {
      return jsonResponse({ error: "retired" }, 403);
    }
    return jsonResponse({
      device_id: deviceId,
      fingerprint,
      status: existing.status,
      ...(existing.status === "pending" ? { retry_after_s: PENDING_RETRY_AFTER_S } : {}),
    });
  }

  const enrolled = await deps.db.transaction(async (tx) => {
    const claimed = await tx
      .update(channels)
      .set({ enrollmentOpenUntil: null })
      .where(
        and(eq(channels.name, "canary"), sql`${channels.enrollmentOpenUntil} > now()`),
      )
      .returning({ name: channels.name });

    if (claimed.length === 0) {
      return false;
    }

    // Explicit column list matches bac_checkin's column-scoped INSERT grant;
    // Postgres enforces status = 'pending' via column default.
    await tx.execute(
      sql`INSERT INTO public.devices (id, public_key, channel, active_build)
          VALUES (${deviceId}, ${payload.public_key}, 'canary', ${payload.build})
          ON CONFLICT (id) DO NOTHING`,
    );
    return true;
  });

  if (!enrolled) {
    // Handle concurrent same-device retry that raced with the first enroll.
    const [raced] = await deps.db
      .select({ status: devices.status })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);
    if (raced && raced.status !== "retired") {
      return jsonResponse({
        device_id: deviceId,
        fingerprint,
        status: raced.status,
        ...(raced.status === "pending" ? { retry_after_s: PENDING_RETRY_AFTER_S } : {}),
      });
    }
    return jsonResponse(
      { error: "enrollment_closed", retry_after_s: PENDING_RETRY_AFTER_S },
      403,
    );
  }

  console.info(JSON.stringify({ event: "enroll", build: payload.build }));
  return jsonResponse({
    device_id: deviceId,
    fingerprint,
    status: "pending",
    retry_after_s: PENDING_RETRY_AFTER_S,
  });
}

export async function handleCheckin(req: Request, deps: CheckinDeps): Promise<Response> {
  const read = await readJoseBody(req);
  if (!read.ok) return read.response;

  const nowMs = deps.nowMs?.() ?? Date.now();
  let kid: string;
  try {
    // Validate alg, kid format, path, and clock skew before touching the DB.
    kid = peekCheckinKid(read.body, { nowMs });
  } catch (err) {
    if (err instanceof ProtocolError) return mapProtocolError(err);
    throw err;
  }

  const [device] = await deps.db
    .select({
      id: devices.id,
      publicKey: devices.publicKey,
      status: devices.status,
      channel: devices.channel,
      pinnedBuild: devices.pinnedBuild,
      hold: devices.hold,
      committedFloor: devices.committedFloor,
      lastCheckinTsMs: devices.lastCheckinTsMs,
    })
    .from(devices)
    .where(eq(devices.id, kid))
    .limit(1);

  if (!device) {
    return jsonResponse({ error: "rejected" }, 403);
  }

  let verified: Awaited<ReturnType<typeof verifyCheckinJws>>;
  try {
    // Always verify signature before checking status or replay state.
    verified = await verifyCheckinJws(read.body, {
      publicKey: device.publicKey,
      lastCheckinTsMs: device.status === "active" ? device.lastCheckinTsMs : -1,
      nowMs,
    });
  } catch (err) {
    if (err instanceof ProtocolError) return mapProtocolError(err);
    throw err;
  }

  if (device.status === "pending") {
    return jsonResponse({ error: "pending", retry_after_s: PENDING_RETRY_AFTER_S }, 403);
  }
  if (device.status !== "active") {
    return jsonResponse({ error: "retired" }, 403);
  }

  const { iatMs, payload } = verified;
  const now = new Date(nowMs);

  // Atomically advance watermark, update runtime columns, and apply any
  // attempt_event (guarded to open attempts only so terminal rows can never be
  // overwritten or reopened into a 23505 loop).
  const txResult = await deps.db.transaction(async (tx) => {
    const updated = await tx
      .update(devices)
      .set({
        activeBuild: payload.build,
        activeSlot: payload.active_slot,
        committedFloor: sql`GREATEST(${devices.committedFloor}, ${payload.committed_floor})`,
        health: {
          ...payload.health,
          update_state: payload.update_state,
          slot_committed: payload.slot_committed,
          units: payload.units,
        },
        lastSeenAt: now,
        lastCheckinTsMs: iatMs,
      })
      .where(
        and(
          eq(devices.id, device.id),
          eq(devices.status, "active"),
          lt(devices.lastCheckinTsMs, iatMs),
        ),
      )
      .returning({ committedFloor: devices.committedFloor });

    if (updated.length === 0) {
      return null;
    }

    if (payload.attempt_event) {
      const ev = payload.attempt_event;
      const isOpenTarget = (OPEN_ATTEMPT_STATES as readonly string[]).includes(ev.state);
      // Terminal events may also finalize an already-expired (superseded) attempt
      // without risking the single-open-attempt unique index, while still never
      // overwriting committed/rolled_back/failed/inconclusive rows.
      const allowedFrom = isOpenTarget
        ? [...OPEN_ATTEMPT_STATES]
        : ([...OPEN_ATTEMPT_STATES, "expired"] as const);
      await tx
        .update(updateAttempts)
        .set({
          state: ev.state,
          reason: ev.reason ?? null,
          updatedAt: now,
        })
        .where(
          and(
            eq(updateAttempts.id, ev.attempt_id),
            eq(updateAttempts.deviceId, device.id),
            inArray(updateAttempts.state, [...allowedFrom]),
          ),
        );
    }

    return { committedFloor: updated[0]!.committedFloor };
  });

  if (!txResult) {
    return jsonResponse({ error: "REPLAY" }, 409);
  }

  const flags = await deps.getFlags();
  const checkinIntervalS = clampCheckinIntervalS(flags.checkinIntervalS);
  const directive = await selectOffer(deps.db, {
    device: {
      id: device.id,
      channel: device.channel,
      pinnedBuild: device.pinnedBuild,
      hold: device.hold,
      committedFloor: txResult.committedFloor,
    },
    payload,
    otaPaused: flags.otaPaused,
    nowMs,
    signBundleUrl: deps.signBundleUrl,
  });

  // Omit device_id from request logs so Vercel's IP access logs cannot be
  // joined to a specific box.
  console.info(
    JSON.stringify({
      event: "checkin",
      build: payload.build,
      action: directive.action,
    }),
  );

  return jsonResponse({
    checkin_interval_s: checkinIntervalS,
    directive,
  });
}
