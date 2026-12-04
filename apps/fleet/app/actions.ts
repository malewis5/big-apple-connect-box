"use server";

import { redirect } from "next/navigation";
import type { ChannelName } from "@bac/fleet-db";
import {
  AdminInputError,
  approvePendingDevice,
  closeEnrollmentWindow,
  openEnrollmentWindow,
  reactivateDevice,
  rejectPendingDevice,
  retireDevice,
  setReleaseStatus,
  startRollout,
  transitionRollout,
  updateDeviceSettings,
} from "../src/lib/admin";
import { getFleetDb } from "../src/lib/runtime";

function str(formData: FormData, key: string): string {
  const v = formData.get(key);
  return typeof v === "string" ? v.trim() : "";
}

async function runOrRedirect(path: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof AdminInputError) {
      redirect(`${path}?error=${encodeURIComponent(err.message)}`);
    }
    console.error("Unexpected admin action error:", err);
    redirect(`${path}?error=${encodeURIComponent("Action failed (check Runtime Logs)")}`);
  }
  redirect(path);
}

export async function openEnrollmentAction(): Promise<void> {
  await runOrRedirect("/", () => openEnrollmentWindow(getFleetDb()).then(() => undefined));
}

export async function closeEnrollmentAction(): Promise<void> {
  await runOrRedirect("/", () => closeEnrollmentWindow(getFleetDb()));
}

export async function approveDeviceAction(formData: FormData): Promise<void> {
  await runOrRedirect("/", () =>
    approvePendingDevice(getFleetDb(), {
      deviceId: str(formData, "deviceId"),
      label: str(formData, "label"),
    }),
  );
}

export async function rejectDeviceAction(formData: FormData): Promise<void> {
  await runOrRedirect("/", () => rejectPendingDevice(getFleetDb(), str(formData, "deviceId")));
}

export async function updateDeviceAction(formData: FormData): Promise<void> {
  await runOrRedirect("/", async () => {
    const deviceId = str(formData, "deviceId");
    const label = str(formData, "label");
    const channelRaw = str(formData, "channel");
    const channel: ChannelName | undefined =
      channelRaw === "canary" || channelRaw === "stable" ? channelRaw : undefined;
    const pinRaw = str(formData, "pinnedBuild");
    const pinnedBuild = pinRaw === "" ? null : Number(pinRaw);
    if (pinnedBuild !== null && !Number.isInteger(pinnedBuild)) {
      throw new AdminInputError("Invalid pinned build");
    }
    const hold = formData.get("hold") === "on";

    await updateDeviceSettings(getFleetDb(), {
      deviceId,
      ...(label ? { label } : {}),
      ...(channel ? { channel } : {}),
      pinnedBuild,
      hold,
    });
  });
}

export async function retireDeviceAction(formData: FormData): Promise<void> {
  await runOrRedirect("/", async () => {
    const deviceId = str(formData, "deviceId");
    const expectedLabel = str(formData, "expectedLabel");
    const confirmLabel = str(formData, "confirmLabel");
    if (expectedLabel && confirmLabel !== expectedLabel) {
      throw new AdminInputError(`Type "${expectedLabel}" to confirm retirement`);
    }
    await retireDevice(getFleetDb(), deviceId);
  });
}

export async function reactivateDeviceAction(formData: FormData): Promise<void> {
  await runOrRedirect("/", () => reactivateDevice(getFleetDb(), str(formData, "deviceId")));
}

export async function setReleaseStatusAction(formData: FormData): Promise<void> {
  await runOrRedirect("/releases", async () => {
    const build = Number(str(formData, "build"));
    const status = str(formData, "status");
    if (!Number.isInteger(build) || build < 1 || (status !== "good" && status !== "bad")) {
      throw new AdminInputError("Invalid release status input");
    }
    await setReleaseStatus(getFleetDb(), { build, status });
  });
}

export async function startRolloutAction(formData: FormData): Promise<void> {
  await runOrRedirect("/rollouts", async () => {
    const channelRaw = str(formData, "channel");
    if (channelRaw !== "canary" && channelRaw !== "stable") {
      throw new AdminInputError("Invalid channel");
    }
    const releaseBuild = Number(str(formData, "releaseBuild"));
    if (!Number.isInteger(releaseBuild) || releaseBuild < 1) {
      throw new AdminInputError("Invalid release build");
    }
    const soakHours = Number(str(formData, "soakHours") || "24");
    const firstDeviceId = str(formData, "firstDeviceId") || undefined;
    const allowDowngrade = formData.get("allowDowngrade") === "on";

    await startRollout(getFleetDb(), {
      channel: channelRaw,
      releaseBuild,
      soakHours,
      firstDeviceId,
      allowDowngrade,
    });
  });
}

export async function transitionRolloutAction(formData: FormData): Promise<void> {
  await runOrRedirect("/rollouts", async () => {
    const rolloutId = str(formData, "rolloutId");
    const transition = str(formData, "transition");
    if (transition !== "pause" && transition !== "resume" && transition !== "abort") {
      throw new AdminInputError("Invalid rollout transition");
    }
    await transitionRollout(getFleetDb(), { rolloutId, transition });
  });
}
