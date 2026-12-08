import { revalidatePath } from "next/cache";
import { freshSession, type ReadSession } from "../lib/session.ts";
import type { FleetStore } from "./model.ts";
import { getStore, isHash } from "./store.ts";

export async function ship(
  form: FormData,
  read: ReadSession = freshSession,
  store: () => Pick<FleetStore, "markShipped"> = getStore,
  now = () => new Date(),
) {
  if (!(await read())?.user) throw new Error("Sign in to do this");
  const key = form.get("key");
  if (typeof key !== "string" || !isHash(key)) return null;
  return await store().markShipped(key, now()) ? key : null;
}

export async function markBoxShipped(form: FormData) {
  "use server";
  const key = await ship(form);
  if (key) revalidatePath(`/box/${key}`);
}
