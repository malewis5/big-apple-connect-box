import { revalidatePath } from "next/cache";
import { freshSession, type ReadSession } from "../lib/session.ts";
import { getStore, isHash } from "./store.ts";
import type { FleetStore } from "./model.ts";

// Only the two form handlers are server actions. Their dependencies cannot be supplied by a client.
export async function decide(
  action: "approve" | "dismiss",
  form: FormData,
  read: ReadSession = freshSession,
  store: () => Pick<FleetStore, "approve" | "dismiss"> = getStore,
  now = () => new Date(),
) {
  if (!(await read())?.user) throw new Error("Sign in to do this");
  const key = form.get("key");
  if (typeof key !== "string" || !isHash(key)) return;
  if (action === "approve") await store().approve(key, now());
  else await store().dismiss(key);
}

export async function approveBox(form: FormData) {
  "use server";
  await decide("approve", form);
  revalidatePath("/");
}

export async function dismissBox(form: FormData) {
  "use server";
  await decide("dismiss", form);
  revalidatePath("/");
}
