import { createJiti } from "jiti";
import { JSDOM } from "jsdom";
import messages from "../../messages/en.json" with { type: "json" };

export { messages };

const { window } = new JSDOM("<!doctype html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});
Object.assign(globalThis, {
  __UI_SDK_STRICT__: true,
  window,
  location: window.location,
  document: window.document,
  getComputedStyle: window.getComputedStyle,
  requestAnimationFrame: window.requestAnimationFrame,
  cancelAnimationFrame: window.cancelAnimationFrame,
});
for (const key of Object.getOwnPropertyNames(window)) {
  if (/^HTML.*Element$|Event$/.test(key) || ["Node", "Element", "MutationObserver", "FormData"].includes(key)) {
    Object.assign(globalThis, { [key]: window[key] });
  }
}

// jsdom gaps the ui-sdk popup, focus and field behaviors read.
window.Element.prototype.checkVisibility = function () { return !this.closest("[inert]"); };
window.Element.prototype.getAnimations = () => [];
window.Element.prototype.scrollIntoView = function () {};
window.Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
window.HTMLElement.prototype.showPopover = function () {};
window.HTMLElement.prototype.hidePopover = function () {};
document.elementFromPoint = () => null;
document.elementsFromPoint = () => [];
window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.ShadowRoot ??= window.ShadowRoot;
document.head.append(
  Object.assign(document.createElement("style"), {
    textContent: "[popover] { display: block !important }",
  }),
);
window.print = () => {};

const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { createAgent } = await import("@ui-sdk/react/agent");

export { act, cleanup, fireEvent, render, screen, waitFor };

export const loader = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
  fsCache: false,
});

// A fresh bridge per test: it has no destroy, so a shared one would keep every
// earlier render's components as `offPage` and an `act` could hit a detached one.
export function makeAgent() {
  return createAgent({ allow: (step) => !step.confirm });
}

export function closeWindow() {
  window.close();
}
