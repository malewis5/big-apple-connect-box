import { mock } from "node:test";
import { createTranslator } from "next-intl";
import messages from "../../messages/en.json" with { type: "json" };
import type { PostgresMeasurementsStore } from "../measurements/postgres-store.ts";

// Jiti resolves these server-only dependencies here, never to a live session or database.
export const getTranslations = () => createTranslator({ locale: "en", messages });
export const currentUserId = mock.fn<() => Promise<string | null>>();
export const listOwnedBoxes = mock.fn<PostgresMeasurementsStore["listOwnedBoxes"]>();
export const getOwnedBoxReport = mock.fn<PostgresMeasurementsStore["getOwnedBoxReport"]>();
export const getMeasurementsStore = mock.fn(() => ({ listOwnedBoxes, getOwnedBoxReport }));
