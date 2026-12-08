// Where Better Auth sends work that can wait until the answer has gone: Next.js's
// `after`, which on Vercel keeps the function alive until it is done. Outside a
// request (the tests, scripts/create-operator.ts) `after` has no request to wait
// for and throws, so the work is let run on its own and its failure is no one's.
//
// Next.js is loaded with a dynamic import, started when this file is, so that
// plain Node can run this too: from outside Next.js, "next/server" cannot be
// found (the script that makes the operator is run so), and that is the same
// as having no request. `schedule` is for the tests.
type Schedule = (task: Promise<unknown>) => void;

const next: Promise<Schedule | null> = import("next/server").then(
  (loaded) => loaded.after,
  () => null,
);

function schedule(task: Promise<unknown>, after: Schedule | null | undefined) {
  try {
    if (!after) throw new Error("no way to run it after the response");
    after(task);
  } catch {
    task.catch(() => {});
  }
}

export function background(task: Promise<unknown>, after?: Schedule) {
  if (after) schedule(task, after);
  else void next.then((loaded) => schedule(task, loaded));
}
