import { redirect } from "next/navigation";
import { currentUserId } from "@/lib/auth/server";
import type { OwnedBox } from "@/lib/measurements/model";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";
import { DEFAULT_WINDOW_DAYS } from "@/lib/measurements/validate";
import MeasurementsPanel from "../../b/[token]/measurements-panel";
import { getContent, type Content } from "../../content";
import { Link } from "../../link";
import { StepArt } from "../../neighborhood";
import {
  BUTTON_PRIMARY, BUTTON_SECONDARY, PAGE_TITLE, PANEL, STATUS_NOTE, SUBPAGE_TITLE, TEXT_LINK,
} from "../../ui";
import { ClaimConfirmation } from "./claim-confirmation";

function statusLabel(box: OwnedBox, labels: Content["dashboard"]) {
  if (box.status === "waiting") return labels.waiting;
  if (box.status === "offline") return labels.offline;
  return box.has_measurements ? labels.collecting : labels.awaitingData;
}

export async function OwnedBoxes({ searchParams }: Pick<PageProps<"/dashboard">, "searchParams">) {
  const userId = await currentUserId();
  if (!userId) redirect("/sign-in");

  const store = getMeasurementsStore();
  const [{ dashboard, boxPage, locale }, query, boxes] = await Promise.all([
    getContent(),
    searchParams,
    store?.listOwnedBoxes(userId).catch(() => null),
  ]);
  if (!store || !boxes) {
    return <p role="status" className={`mx-auto ${STATUS_NOTE}`}>{dashboard.unavailable}</p>;
  }
  if (!boxes.length) {
    return (
      <div className="m-auto w-full max-w-lg text-center">
        <div className="mx-auto max-w-xs sm:max-w-sm">
          <StepArt step="checks" />
        </div>
        <h1 className={`mt-6 ${PAGE_TITLE}`}>{dashboard.empty}</h1>
        <p className="mx-auto mt-4 max-w-sm text-lg leading-relaxed text-balance text-copy">
          {dashboard.description}
        </p>
        <Link href="/claim" className={`mt-6 ${BUTTON_PRIMARY}`}>{dashboard.claim}</Link>
      </div>
    );
  }

  // Query parameters can only select a box already listed for this session.
  const requested = query.claimed ?? query.box;
  const selected = boxes.find((box) => box.box_id === requested) ?? boxes[0];
  const report = selected.has_measurements
    ? await store.getOwnedBoxReport(userId, selected.box_id, DEFAULT_WINDOW_DAYS).catch(() => null)
    : null;

  return (
    <div className="mx-auto w-full max-w-2xl space-y-8 wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-4 print:hidden">
        <h1 className={SUBPAGE_TITLE}>{dashboard.boxes}</h1>
        <Link href="/claim" className={BUTTON_SECONDARY}>{dashboard.addAnother}</Link>
      </div>
      {selected.box_id === query.claimed ? (
        <ClaimConfirmation
          key={selected.box_id}
          boxId={selected.box_id}
          message={dashboard.claimed(selected.box_id)}
        />
      ) : null}
      <ul className="space-y-3 print:hidden">
        {boxes.map((box) => {
          const current = box.box_id === selected.box_id;
          const summary = (
            <>
              <span className={`font-mono text-sm ${current ? "" : TEXT_LINK}`}>
                {boxPage.boxIdLabel} {box.box_id}
              </span>
              <span className="font-medium">{statusLabel(box, dashboard)}</span>
            </>
          );
          const row = `${PANEL} flex flex-wrap items-center justify-between gap-2 p-4`;
          return (
            <li key={box.box_id}>
              {current ? (
                <div aria-current="true" className={`${row} ring-2 ring-emerald-700`}>{summary}</div>
              ) : (
                <Link
                  href={`/dashboard?box=${encodeURIComponent(box.box_id)}`}
                  className={`${row} hover:bg-mint/60`}
                >
                  {summary}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
      {selected.status === "waiting" ? (
        <ol className="list-decimal space-y-2 pl-5 text-copy">
          {boxPage.setup.steps.map((step) => <li key={step.key}>{step.text}</li>)}
        </ol>
      ) : selected.status === "offline" ? (
        <p className="text-copy">{boxPage.states.offline.note}</p>
      ) : !selected.has_measurements ? (
        <p className="text-copy">{boxPage.states.waiting.note}</p>
      ) : null}
      {report ? (
        <MeasurementsPanel
          key={selected.box_id}
          locale={locale}
          initial={report}
          labels={{
            boxIdLabel: boxPage.boxIdLabel,
            windowLabel: boxPage.windowLabel,
            windowError: boxPage.windowError,
            days7: boxPage.days7,
            days14: boxPage.days14,
            days30: boxPage.days30,
            metrics: boxPage.metrics,
            units: boxPage.units,
            actions: { ...boxPage.actions, printWarning: dashboard.printWarning },
            outages: boxPage.outages,
            scans: boxPage.scans,
          }}
        />
      ) : selected.has_measurements ? (
        <p role="status" className={STATUS_NOTE}>{boxPage.measurementsUnavailable}</p>
      ) : null}
    </div>
  );
}
