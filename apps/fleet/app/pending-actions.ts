"use server";

import { revalidatePath } from "next/cache";
import { getStore } from "./get-store.ts";
import { approveAs, dismissAs } from "./operator-actions.ts";
import { freshSession } from "../lib/session.ts";

// The two buttons on a pending box. Each is a form with the box's hash in a
// hidden field. A server action is a public address that anyone can post to,
// so each one asks for the operator again (operator-actions.ts), from the
// database and not from the cookie that pages go by (lib/session.ts), and the
// sign-in on the pages is no protection for them.
export async function approveBox(form: FormData) {
  await approveAs(form, { read: freshSession, store: getStore() });
  revalidatePath("/");
}

export async function dismissBox(form: FormData) {
  await dismissAs(form, { read: freshSession, store: getStore() });
  revalidatePath("/");
}
