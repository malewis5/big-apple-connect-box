import type { Pool } from "pg";
import type { IngestBatch } from "../lib/measurements/model.ts";
import { writeBatch } from "../lib/measurements/postgres-store.ts";

// Populate synthetic QR reports directly. A device can never upload to these boxes.
export async function seedReport(pool: Pool, boxId: string, viewHash: string, batch: IngestBatch, now: Date) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `SELECT box_id FROM boxes WHERE box_id = $1 AND view_token_hash = $2 AND owner_id IS NULL FOR UPDATE`,
      [boxId, viewHash],
    );
    if (!rowCount) throw new Error("Missing synthetic report");
    const result = await writeBatch(client, boxId, batch, now);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
