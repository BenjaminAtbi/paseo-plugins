import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { dataPath } from "./data";

// A lasting record of what Load Balancer saw and did: sign-ins, limits, moves between accounts.
// Paseo's daemon log also gets each line, but it rotates within a day or so. One JSON object per
// line; the previous file is kept as events.1.jsonl. Never pass tokens or sign-in codes.

const MAX_BYTES = 2 * 1024 * 1024;
const path = dataPath("events.jsonl");
const previous = dataPath("events.1.jsonl");
let writes: Promise<void> = Promise.resolve();

export type EventDetails = Record<string, string | number | boolean | null | undefined>;

/** Records one event, in order. Never throws: a failed write costs only the record. */
export function logEvent(event: string, message: string, details: EventDetails = {}): void {
  console.log(`[Load Balancer] ${message}`);
  const line = `${JSON.stringify({ at: new Date().toISOString(), event, message, ...details })}\n`;
  writes = writes
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      const size = await stat(path).then((file) => file.size, () => 0);
      if (size + line.length > MAX_BYTES) await rename(path, previous);
      await appendFile(path, line, { mode: 0o600 });
    })
    .catch((error: unknown) => console.error("[Load Balancer] could not write the event log", error instanceof Error ? error.message : error));
}
