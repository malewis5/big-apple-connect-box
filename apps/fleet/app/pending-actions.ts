"use server";

import { revalidatePath } from "next/cache";
import { getStore } from "./get-store.ts";
import { isHash } from "./store.ts";

// The two buttons on a pending box. Each is a form with the box's hash in a
// hidden field; a hash that is not one is ignored.
const key = (form: FormData) => {
  const value = form.get("key");
  return typeof value === "string" && isHash(value) ? value : null;
};

export async function approve(form: FormData) {
  const box = key(form);
  if (box) await getStore().approve(box, new Date());
  revalidatePath("/");
}

export async function dismiss(form: FormData) {
  const box = key(form);
  if (box) await getStore().dismiss(box);
  revalidatePath("/");
}
