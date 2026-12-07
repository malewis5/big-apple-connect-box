import { checkin } from "./checkin.ts";
import { connect, save } from "./store.ts";

// POST is the only method here; Next.js answers the others with 405. Each
// check-in opens a connection to the store and closes it.
export const POST = (request: Request) =>
  checkin(request, async (key, box) => {
    const client = await connect();
    try {
      return await save(client, process.env.VERCEL_ENV ?? "development", key, box, new Date());
    } finally {
      client.destroy();
    }
  });
