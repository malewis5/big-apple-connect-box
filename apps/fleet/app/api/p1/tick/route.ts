import { del } from "@vercel/blob";
import { createAlertEmailSenderFromEnv, runP1Tick } from "../../../../src/lib/p1/run";
import { getFleetDb } from "../../../../src/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCHEDULE_EVENT_TYPE = "com.vercel.schedule.v1beta";

/**
 * Private Vercel Schedule (`schedule/v1beta`) target for the 15-minute P1 tick.
 * Has no public URL and requires no `CRON_SECRET`; only Vercel's scheduler can invoke it.
 */
export async function POST(request: Request): Promise<Response> {
  if (request.headers.get("ce-type") !== SCHEDULE_EVENT_TYPE) {
    return Response.json({ error: "INVALID_SCHEDULE_EVENT" }, { status: 400 });
  }

  const scheduleName = request.headers.get("ce-vssschedulename") ?? "unknown";
  const executionId = request.headers.get("ce-id") ?? "unknown";
  const scheduledAt = request.headers.get("ce-vssscheduledat");

  const db = getFleetDb();
  const email = createAlertEmailSenderFromEnv();
  if (!email.configured) {
    console.warn(
      JSON.stringify({
        event: "p1_tick_resend_unconfigured",
        schedule: scheduleName,
        execution_id: executionId,
      }),
    );
  }

  const summary = await runP1Tick({
    db,
    sendEmail: email.sender,
    deleteBlob: async (pathname: string) => {
      await del(pathname);
    },
  });

  console.info(
    JSON.stringify({
      event: "p1_tick",
      schedule: scheduleName,
      execution_id: executionId,
      scheduled_at: scheduledAt,
      ok: summary.ok,
      duration_ms: summary.durationMs,
      rollouts_ok: summary.rollouts.ok,
      rollouts_evaluated: summary.rollouts.ok ? summary.rollouts.result.evaluated : null,
      alerts_ok: summary.alerts.ok,
      alerts_triggered: summary.alerts.ok ? summary.alerts.result.triggered.length : null,
      alerts_recovered: summary.alerts.ok ? summary.alerts.result.recovered.length : null,
      alerts_failed: summary.alerts.ok ? summary.alerts.result.failed.length : null,
      retention_ok: summary.retention.ok,
      retention_pruned: summary.retention.ok ? summary.retention.result.pruned.length : null,
      retention_failed: summary.retention.ok ? summary.retention.result.failed.length : null,
    }),
  );

  return Response.json(summary, { status: summary.ok ? 200 : 500 });
}
