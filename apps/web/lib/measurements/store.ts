import type {
  BoxMeasurements,
  BoxMeta,
  BoxRecord,
  BoxViewData,
  IngestBatch,
  IngestResult,
  ProvisionBoxInput,
} from "./model.ts";

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export type UploadPolicy = { upload_since: string | null };

export interface MeasurementsStore {
  provisionBox(input: ProvisionBoxInput, now?: Date): Promise<BoxRecord>;
  // null: unknown device. A known device can measure locally in either state.
  uploadPolicy(ingestTokenHash: string): Promise<UploadPolicy | null>;
  ingestByTokenHash(
    ingestTokenHash: string,
    batch: IngestBatch,
    now?: Date,
  ): Promise<IngestResult | null>;
  getBoxMetaByTokenHash(
    viewTokenHash: string,
    now?: Date,
  ): Promise<BoxMeta | null>;
  getBoxMeasurements(
    boxId: string,
    days: number,
    now?: Date,
  ): Promise<BoxMeasurements>;
  getBoxViewByTokenHash(
    viewTokenHash: string,
    days: number,
    now?: Date,
  ): Promise<BoxViewData | null>;
  deleteBoxByViewTokenHash(viewTokenHash: string): Promise<boolean>;
}
