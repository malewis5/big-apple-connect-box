"use client";

import { useActionState, useId } from "react";
import { Button } from "@/components/ui/button";

export function MarkShippedForm({ action, boxKey, alreadyShipped }: {
  action: (form: FormData) => Promise<void>;
  boxKey: string;
  alreadyShipped: boolean;
}) {
  const reminder = useId();
  const [, submit, pending] = useActionState(async (_: null, form: FormData) => {
    await action(form);
    return null;
  }, null);
  return (
    <form action={submit} className="flex flex-col items-start gap-2">
      <input type="hidden" name="key" value={boxKey} />
      <p id={reminder} className="text-[13px] text-muted-foreground">Unplug the box before marking it as shipped.</p>
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={pending}
        focusableWhenDisabled
        aria-busy={pending || undefined}
        aria-describedby={reminder}
        data-agent-confirm="Unplug the box before marking it as shipped. This resets the shipping time and waits for its next check-in."
      >
        {pending ? "Marking shipped…" : alreadyShipped ? "Mark shipped again" : "Mark shipped"}
      </Button>
    </form>
  );
}
