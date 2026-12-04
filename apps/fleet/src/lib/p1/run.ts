import type { AnyFleetDb } from "@bac/fleet-db";
import {
  createResendEmailSender,
  evaluateAlerts,
  type AlertEmail,
  type AlertEmailSender,
  type AlertEvaluationResult,
} from "./alerts";
import {
  pruneOldBundles,
  type DeleteBlob,
  type PruneOldBundlesResult,
} from "./retention";
import {
  evaluateRollouts,
  type RolloutEvaluationSummary,
} from "./rollouts";

export type PhaseResult<T> =
  | { ok: true; durationMs: number; result: T }
  | { ok: false; durationMs: number; error: string };

export interface RunP1TickDeps {
  db: AnyFleetDb;
  nowMs?: number;
  sendEmail: AlertEmailSender;
  deleteBlob: DeleteBlob;
  openAttemptTimeoutMs?: number;
  /** Optional phase overrides (primarily for testing phase error isolation). */
  phases?: {
    evaluateRollouts?: typeof evaluateRollouts;
    evaluateAlerts?: typeof evaluateAlerts;
    pruneOldBundles?: typeof pruneOldBundles;
  };
}

export interface P1TickSummary {
  ok: boolean;
  nowIso: string;
  durationMs: number;
  rollouts: PhaseResult<RolloutEvaluationSummary>;
  alerts: PhaseResult<AlertEvaluationResult>;
  retention: PhaseResult<PruneOldBundlesResult>;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Builds an `AlertEmailSender` from `RESEND_API_KEY`, `ALERT_EMAIL_FROM`, and
 * `ALERT_EMAIL_TO` (comma-separated). When unset (e.g. preview deployments),
 * returns a graceful no-op logger instead of throwing.
 */
export function createAlertEmailSenderFromEnv(
  env: Record<string, string | undefined> = process.env,
): { configured: boolean; sender: AlertEmailSender } {
  const apiKey = env.RESEND_API_KEY?.trim() ?? "";
  const from = env.ALERT_EMAIL_FROM?.trim() ?? "";
  const to = (env.ALERT_EMAIL_TO ?? "")
    .split(",")
    .map((addr) => addr.trim())
    .filter(Boolean);

  if (apiKey && from && to.length > 0) {
    return {
      configured: true,
      sender: createResendEmailSender({ apiKey, from, to }),
    };
  }

  return {
    configured: false,
    sender: async (email: AlertEmail): Promise<void> => {
      console.info(
        JSON.stringify({
          event: "p1_alert_email_skipped",
          reason: "resend_env_unset",
          subject: email.subject,
        }),
      );
    },
  };
}

async function runPhase<T>(
  phase: "rollouts" | "alerts" | "retention",
  fn: () => Promise<T>,
): Promise<PhaseResult<T>> {
  const start = Date.now();
  try {
    const result = await fn();
    return { ok: true, durationMs: Date.now() - start, result };
  } catch (err) {
    const error = formatError(err);
    console.error(JSON.stringify({ event: "p1_phase_error", phase, error }));
    return { ok: false, durationMs: Date.now() - start, error };
  }
}

/**
 * Runs the 15-minute P1 maintenance tick sequentially:
 * 1. `evaluateRollouts` (stage advance, completion, halt, cohort-drift/timeout expiry)
 * 2. `evaluateAlerts` (edge-triggered Resend notifications, including newly halted rollouts)
 * 3. `pruneOldBundles` (Blob retention cleanup, respecting updated `channels.current_build`)
 *
 * Each phase is isolated so an error in one phase never blocks the others.
 */
export async function runP1Tick(deps: RunP1TickDeps): Promise<P1TickSummary> {
  const start = Date.now();
  const nowMs = deps.nowMs ?? start;

  const runRollouts = deps.phases?.evaluateRollouts ?? evaluateRollouts;
  const runAlerts = deps.phases?.evaluateAlerts ?? evaluateAlerts;
  const runRetention = deps.phases?.pruneOldBundles ?? pruneOldBundles;

  const rollouts = await runPhase("rollouts", () =>
    runRollouts(deps.db, {
      nowMs,
      ...(deps.openAttemptTimeoutMs !== undefined
        ? { openAttemptTimeoutMs: deps.openAttemptTimeoutMs }
        : {}),
    }),
  );

  const alerts = await runPhase("alerts", () =>
    runAlerts(deps.db, {
      nowMs,
      sendEmail: deps.sendEmail,
    }),
  );

  const retention = await runPhase("retention", () =>
    runRetention(deps.db, {
      nowMs,
      deleteBlob: deps.deleteBlob,
    }),
  );

  return {
    ok: rollouts.ok && alerts.ok && retention.ok,
    nowIso: new Date(nowMs).toISOString(),
    durationMs: Date.now() - start,
    rollouts,
    alerts,
    retention,
  };
}
