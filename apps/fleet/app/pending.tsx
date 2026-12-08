import { Button } from "@ui-sdk/react/button";
import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { hour } from "./events";
import { approveBox, dismissBox } from "./pending-actions";
import { requireOperator } from "../lib/session.ts";
import { readPending } from "./store";

// A button that does one thing to one box: a form with the box's hash in it,
// which the server action reads.
function Act({ action, box, children }: { action: (form: FormData) => Promise<void>; box: string; children: string }) {
  return (
    <form action={action}>
      <input type="hidden" name="key" value={box} />
      <Button type="submit">{children}</Button>
    </form>
  );
}

// The boxes that have checked in with a good signature and wait to be let
// in. Until approved, a box is kept out of the fleet, and may not upload.
// Nothing is drawn when none is waiting.
export async function Pending() {
  await requireOperator();
  const waiting = await readPending();
  if (waiting.length === 0) return null;
  return (
    <section className="vbg-section">
      <h2>Pending {waiting.length}</h2>
      <ScrollArea>
        <ScrollAreaViewport className="vbg-table-wrap" role="region" aria-label="Pending boxes">
          <ScrollAreaContent render={<table />}>
            <thead>
              <tr>
                <th scope="col">Box</th>
                <th scope="col">Version</th>
                <th scope="col" className="vbg-numeric">
                  First seen
                </th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {waiting.map((box) => (
                <tr key={box.key}>
                  <th scope="row" className="vbg-mono" title={box.key}>
                    {box.key.slice(0, 8)}
                  </th>
                  <td>{box.version}</td>
                  <td className="vbg-numeric">
                    <time dateTime={box.first_seen}>{hour(box.first_seen)}</time>
                  </td>
                  <td>
                    <div className="vbg-cluster">
                      <Act action={approveBox} box={box.key}>
                        Approve
                      </Act>
                      <Act action={dismissBox} box={box.key}>
                        Dismiss
                      </Act>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </ScrollAreaContent>
        </ScrollAreaViewport>
      </ScrollArea>
    </section>
  );
}
