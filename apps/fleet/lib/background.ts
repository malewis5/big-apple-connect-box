import { after } from "next/server";

// Where Better Auth sends work that can wait until the answer has gone: Next.js's
// `after`, which on Vercel keeps the function alive until it is done. Outside a
// request (the tests, scripts/create-operator.ts) `after` has no request to wait
// for and throws, so the work is let run on its own and its failure is no one's.
// `schedule` is for the tests.
export function background(task: Promise<unknown>, schedule: (task: Promise<unknown>) => void = after) {
  try {
    schedule(task);
  } catch {
    task.catch(() => {});
  }
}
