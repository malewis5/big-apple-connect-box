import type { FleetStore } from "./fleet-store.ts";
import { operatorOrNull, type ReadSession } from "../lib/operator.ts";

// What the two buttons on a pending box do, apart from the framework: only
// an operator who is signed in may do either, and a call from anyone else
// changes nothing and fails. A hash that is not one is ignored.
// (pending-actions.ts has the server actions that call these.)
const isHash = (text: string) => /^[0-9a-f]{64}$/.test(text);

export type Deps = { read: ReadSession; store: FleetStore; now?: () => Date };

async function decide(form: FormData, deps: Deps, change: (store: FleetStore, key: string, now: Date) => Promise<unknown>) {
  if (!(await operatorOrNull(deps.read))) throw new Error("Sign in to do this");
  const key = form.get("key");
  if (typeof key === "string" && isHash(key)) await change(deps.store, key, (deps.now ?? (() => new Date()))());
}

export const approveAs = (form: FormData, deps: Deps) => decide(form, deps, (store, key, now) => store.approve(key, now));
export const dismissAs = (form: FormData, deps: Deps) => decide(form, deps, (store, key) => store.dismiss(key));
