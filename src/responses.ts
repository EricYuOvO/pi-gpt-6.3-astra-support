// Author: Eric Yu
// Date: 2026-12-14

// OpenAI Responses format (stateless HTTP/SSE). The server decides which
// models support persistent reasoning, including provider-specific aliases.
export type Item = Record<string, unknown>;

export function isItem(value: unknown): value is Item {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Pi 1.10 sends a baseline effort AND configuration_update entries (including
// one at the end of input). Replacing those with persistent updates would renew
// the deadline on every tool result. Drop only effort, not unrelated settings.
function withoutFixedEffort(input: unknown[]): unknown[] {
  const result: unknown[] = [];
  for (const item of input) {
    if (!isItem(item) || item.type !== "configuration_update" ||
        !isItem(item.reasoning) || !("effort" in item.reasoning)) {
      result.push(item);
      continue;
    }
    const { reasoning, ...update } = item;
    const { effort: _, ...rest } = reasoning;
    if (Object.keys(rest).length) update.reasoning = rest;
    if (Object.keys(update).some(key => key !== "type" && key !== "id")) result.push(update);
  }
  return result;
}

export function persistentRequest(payload: unknown, history: Replay): Item | undefined {
  if (!isItem(payload) || typeof payload.model !== "string" || !payload.model.trim() || !Array.isArray(payload.input) ||
      "messages" in payload || payload.conversation != null || payload.previous_response_id != null ||
      payload.store === true || payload.background === true || payload.stream === false) return;
  const { truncation: _, reasoning_effort: _legacy, ...request } = payload;
  const reasoning = isItem(payload.reasoning) ? { ...payload.reasoning } : {};
  delete reasoning.effort;
  const experimental = isItem(reasoning.experimental) ? reasoning.experimental : {};
  const tools = Array.isArray(payload.tools) ? [...payload.tools] : [];
  if (!tools.some(tool => isItem(tool) && tool.type === "clock")) tools.push({ type: "clock" });
  const include = new Set(Array.isArray(payload.include) ? payload.include : []);
  include.add("reasoning.encrypted_content");
  return {
    ...request,
    store: false,
    tools,
    include: [...include],
    reasoning: {
      ...reasoning,
      experimental: { ...experimental, persistent: { deadline: "24h" } },
    },
    input: history.restore(withoutFixedEffort(payload.input)),
  };
}

// These four kinds become Pi assistant content blocks. Everything else in
// response.output (including the hosted clock) needs to travel alongside them.
function anchor(item: unknown): string | undefined {
  if (!isItem(item)) return;
  switch (item.type) {
    case "message":
    case "reasoning":
      return typeof item.id === "string" ? `${item.type}:${item.id}` : undefined;
    case "function_call":
    case "custom_tool_call":
      return typeof item.call_id === "string" ? `${item.type}:${item.call_id}` : undefined;
  }
}

// Preserve the wire representation (notably phase, annotations and the exact
// JSON argument string), but never undo a subsequent edit to the transcript.
function originalIfUnedited(raw: Item, current: Item): Item {
  switch (raw.type) {
    case "message": {
      const text = (item: Item) => Array.isArray(item.content)
        ? item.content.map(part => part.text ?? part.refusal ?? "").join("") : item.content;
      return raw.role === current.role && text(raw) === text(current) ? raw : current;
    }
    case "function_call":
      if (raw.name !== current.name || typeof raw.arguments !== "string") return current;
      try {
        return JSON.stringify(JSON.parse(raw.arguments)) === current.arguments ? raw : current;
      } catch { return current; }
    case "custom_tool_call":
      return raw.name === current.name && raw.input === current.input ? raw : current;
    default:
      // Pi replays the complete reasoning signature, including encrypted_content.
      return current;
  }
}

type Slot = { before: Item[]; raw: Item; after: Item[] };

/** One live Pi context. Never append an entire old turn to a new prompt. */
export class Replay {
  private slots = new Map<string, Slot>();

  remember(output: Item[]): void {
    let pending: Item[] = [];
    let last: Slot | undefined;
    for (const item of output) {
      const key = anchor(item);
      if (key) {
        last = { raw: item, before: pending, after: [] };
        this.slots.set(key, last);
        pending = [];
      } else if (typeof item.type === "string" &&
          !["reasoning", "message", "function_call", "custom_tool_call"].includes(item.type)) {
        pending.push(item);
      }
    }
    if (last) last.after = pending;
  }

  restore(input: unknown[]): unknown[] {
    if (!this.slots.size) return input;
    const kept = new Map<string, Slot>();
    const ids = new Set(input.filter(isItem).map(item => item.id).filter(id => typeof id === "string"));
    const result: unknown[] = [];
    const insert = (items: Item[]) => {
      for (const item of items) {
        if (typeof item.id === "string") {
          if (ids.has(item.id)) continue;
          ids.add(item.id);
        }
        result.push(item);
      }
    };
    for (const item of input) {
      const key = anchor(item);
      const slot = key && this.slots.get(key);
      if (!key || !slot || kept.has(key) || !isItem(item)) {
        result.push(item);
        continue;
      }
      insert(slot.before);
      result.push(originalIfUnedited(slot.raw, item));
      insert(slot.after);
      kept.set(key, slot);
    }
    // Forget removed/compacted messages rather than resurrecting them later.
    this.slots = kept;
    return result;
  }
}

/** Capture only final items. A cancelled stream must not leak into a retry. */
export class ResponseStream {
  private done = new Map<number, Item>();

  private output(terminal: unknown): Item[] {
    const items = Array.isArray(terminal) ? terminal.filter(isItem) : [];
    const ordered = [...this.done].sort(([a], [b]) => a - b);
    if (!items.length) return ordered.map(([, item]) => item);

    // Prefer terminal versions (e.g. encrypted_content added at completion).
    // A gateway can omit hosted items from that list. output_index refers to
    // the original full list, so restore omissions from left to right.
    const ids = new Set(items.map(item => item.id));
    for (const [index, item] of ordered) {
      if (typeof item.id !== "string" || ids.has(item.id)) continue;
      items.splice(index, 0, item);
      ids.add(item.id);
    }
    return items;
  }

  accept(data: unknown): { output: Item[]; expired: boolean; completed: boolean } | undefined {
    if (!isItem(data)) return;
    if (data.type === "response.created") this.done.clear();
    if (data.type === "response.output_item.done" && isItem(data.item)) {
      const index = typeof data.output_index === "number" ? data.output_index : this.done.size;
      this.done.set(index, data.item);
    }
    if (data.type !== "response.completed" && data.type !== "response.incomplete") return;
    if (!isItem(data.response)) return;
    const { output, incomplete_details } = data.response;
    return {
      output: this.output(output),
      expired: isItem(incomplete_details) && incomplete_details.reason === "reasoning_deadline_exceeded",
      completed: data.type === "response.completed",
    };
  }
}
