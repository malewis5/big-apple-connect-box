// One small line drawing for each state a box can be in and each kind of
// event. Screen readers skip the drawing, so its name is always in words
// beside it.
const DRAWN = {
  ok: "M2 6.5l3 3 5-6", // a tick
  behind: "M6 2v8M2.5 6.5 6 10l3.5-3.5", // an arrow down
  stale: "M6 3.5V6l2 1M6 1a5 5 0 1 0 0 10A5 5 0 0 0 6 1", // a clock
  failing: "M2.5 2.5l7 7m0-7-7 7", // a cross
  warning: "M6 2v5.5M6 9.5v.5", // an exclamation mark
  "first seen": "M6 2v8M2 6h8", // a plus
  version: "M6 10V2M2.5 5.5 6 2l3.5 3.5", // an arrow up
  restarted: "M10 6a4 4 0 1 1-1.2-2.8M10 1.5V4H7.5", // an arrow going round
};
export type Drawn = keyof typeof DRAWN;

export function Mark({ of, children }: { of: Drawn; children?: React.ReactNode }) {
  return (
    <span className="vbg-custom-mark">
      <svg className="vbg-viz-mark" data-of={of} viewBox="0 0 12 12" aria-hidden="true">
        <path d={DRAWN[of]} />
      </svg>
      {children}
    </span>
  );
}
