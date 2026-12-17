// Keep the page, notice and navigation on the same left edge.
export const CONTAINER = "mx-auto w-full max-w-6xl px-6";

export const HEADER_CTA =
  "flex min-h-11 items-center rounded-full bg-ink px-4 py-2 text-center text-sm font-semibold text-white transition-colors hover:bg-emerald-950";

// The home page alternates paper, mint and dark backgrounds. Let the heading
// and lead inherit their section's ink so the same scale works on all three.
export const SECTION = "py-10 sm:py-14 lg:py-18";
export const SECTION_TITLE = "text-3xl leading-[1.1] font-semibold tracking-[-0.04em] text-balance sm:text-4xl lg:text-5xl";
export const SECTION_LEAD = "mt-4 max-w-[58ch] text-lg leading-relaxed text-pretty sm:text-xl";
export const TEXT_LINK = "font-semibold text-emerald-800 underline decoration-emerald-700/50 underline-offset-4 hover:text-ink hover:decoration-current";

export const PAGE_SHELL = "flex flex-1 flex-col bg-paper text-ink";
export const PAGE_TITLE = "text-4xl leading-[1.06] font-semibold tracking-[-0.04em] text-balance sm:text-6xl";
export const SUBPAGE_TITLE = "text-3xl leading-[1.1] font-semibold tracking-[-0.035em] text-balance sm:text-4xl";

export const CARD = "rounded-3xl bg-white shadow-card ring-1 ring-ink/10";
export const PANEL = "rounded-2xl border border-ink/15 bg-white";
export const EYEBROW_PILL = "inline-flex rounded-full bg-mint px-3 py-1 text-sm font-medium text-ink";

// On dark ink surfaces the focus ring is the sun, so one ring stays visible on
// either surface; the links and controls there share it.
const DARK_FOCUS = "focus-visible:shadow-none focus-visible:outline-offset-4 focus-visible:outline-sun forced-colors:focus-visible:outline-[Highlight]";
export const TEXT_LINK_DARK = `${DARK_FOCUS} font-medium text-white underline decoration-white/60 underline-offset-4 hover:text-sun hover:decoration-current`;

export const NAV_LINK = "inline-flex min-h-11 items-center rounded-sm text-sm font-medium text-emerald-900 underline-offset-4 hover:text-ink hover:underline";

export const BUTTON_PRIMARY = "inline-flex min-h-12 max-w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-ink px-6 py-3 text-center text-base font-semibold text-white transition-colors hover:bg-emerald-950 data-disabled:cursor-wait data-disabled:opacity-75 data-pending:cursor-wait";
export const BUTTON_PRIMARY_COMPACT = "inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-full bg-ink px-4 py-2 text-center text-sm font-semibold text-white transition-colors hover:bg-emerald-950 data-disabled:cursor-wait data-disabled:opacity-75 data-pending:cursor-wait";
export const BUTTON_SECONDARY = "inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-full border border-ink/25 bg-white px-4 py-2 text-center text-sm font-semibold text-ink transition-colors hover:bg-mint/60 data-disabled:opacity-50 data-pending:cursor-wait";
export const BUTTON_ON_DARK = `${DARK_FOCUS} inline-flex min-h-12 max-w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-mint px-6 py-3 text-center text-base font-semibold text-ink transition-colors hover:bg-white data-disabled:cursor-wait data-disabled:opacity-80`;
export const BUTTON_DANGER_OUTLINE = "inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-full border border-red-800/30 bg-white px-4 py-2 text-center text-sm font-semibold text-red-800 transition-colors hover:bg-red-50 data-disabled:opacity-50";
export const BUTTON_DANGER_SOLID = "inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-full bg-red-700 px-4 py-2 text-center text-sm font-semibold text-white transition-colors hover:bg-red-800 data-disabled:cursor-wait data-disabled:opacity-60 data-pending:cursor-wait";

export const FIELD_INPUT_DARK = `${DARK_FOCUS} mt-2 block min-h-12 w-full min-w-0 rounded-xl border-2 border-transparent bg-white px-3.5 py-2.5 text-base text-ink placeholder:text-copy data-invalid:border-red-700`;
export const FIELD_ERROR_DARK = "mt-2 block text-sm font-medium text-red-100";
export const ALERT_ERROR = "rounded-xl bg-red-50 px-4 py-3 text-sm leading-relaxed text-red-900 ring-1 ring-red-900/10";
export const STATUS_NOTE = "rounded-2xl border border-ink/15 bg-mint/40 px-5 py-4 text-sm text-copy";
