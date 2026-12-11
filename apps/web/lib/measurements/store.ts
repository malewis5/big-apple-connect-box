import type {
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

export interface MeasurementsStore {
  provisionBox(input: ProvisionBoxInput, now?: Date): Promise<BoxRecord>;
  ingestByTokenHash(
    ingestTokenHash: string,
    batch: IngestBatch,
    now?: Date,
  ): Promise<IngestResult | null>;
  getBoxViewByTokenHash(
    viewTokenHash: string,
    days: number,
    now?: Date,
  ): Promise<BoxViewData | null>;
  deleteBoxByViewTokenHash(viewTokenHash: string): Promise<boolean>;
}
