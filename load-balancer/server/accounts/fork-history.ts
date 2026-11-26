import type { PluginHookContext } from "@getpaseo/plugin/server";

type SourceAgent = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>;

const MAX_CHARS = 48_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;

/** The installed SDK exposes the projected timeline, which merges streamed message fragments. */
export async function forkHistory(source: SourceAgent): Promise<string> {
  const messages: string[] = [];
  let remaining = MAX_CHARS;
  let truncated = false;
  let cursor: { epoch: string; seq: number } | undefined;

  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await source.timeline.refetch({ direction: cursor ? "before" : "tail", cursor, limit: PAGE_SIZE, projection: "projected" });
    if (page.error) throw new Error(page.error);
    if (page.staleCursor || (cursor && page.epoch !== cursor.epoch)) {
      throw new Error("The source chat history changed while creating the fork. Try again.");
    }

    for (const { item } of [...page.entries].reverse()) {
      const line = item.type === "user_message" ? `User: ${item.text}`
        : item.type === "assistant_message" ? `Assistant: ${item.text}`
        : item.type === "tool_call" ? `Tool: ${item.name} (${item.status})`
        : null;
      if (!line) continue;
      if (line.length + 2 > remaining) {
        if (messages.length === 0) messages.push(`[…]\n${line.slice(-(remaining - 4))}`);
        remaining = 0;
        truncated = true;
        break;
      }
      messages.push(line);
      remaining -= line.length + 2;
    }

    if (!remaining) break;
    truncated = page.hasOlder;
    if (!page.hasOlder || !page.startCursor) break;
    cursor = page.startCursor;
  }

  if (!messages.length) return "";
  const text = messages.reverse().join("\n\n");
  return truncated ? `[Earlier chat history omitted]\n\n${text}` : text;
}
