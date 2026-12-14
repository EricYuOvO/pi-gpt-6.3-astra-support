import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { type Item, persistentRequest, Replay, ResponseStream } from "../src/responses.ts";

const target = { id: "gpt-6.3-astra", provider: "fixture", api: "openai-responses" };
const cutoff = { type: "reasoning_deadline", id: "rd_1", deadline: "2030-02-02T12:00:00Z", reason: "activated" };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{}" };
const body = { model: target.id, input: [], reasoning: { effort: "max" }, stream: true, store: false };

function harness(model = target, flag = false) {
  const handlers = new Map<string, (event: Item, context: unknown) => unknown>();
  let command!: (args: string, context: unknown) => Promise<void>;
  let footer: string | undefined;
  let idle = true;
  const notices: string[] = [];
  const ctx = {
    model, hasUI: true, isIdle: () => idle,
    ui: {
      notify(text: string) { notices.push(text); },
      setStatus(_key: string, text?: string) { footer = text; },
    },
  };
  extension({
    on(name: string, fn: (event: Item, context: unknown) => unknown) { handlers.set(name, fn); },
    registerFlag() {},
    getFlag() { return flag; },
    registerCommand(name: string, options: { handler: typeof command }) {
      assert.equal(name, "persistent");
      command = options.handler;
    },
  } as unknown as ExtensionAPI);
  const emit = (name: string, event: Item = {}) => handlers.get(name)?.({ type: name, ...event }, ctx);
  emit("session_start", { reason: "startup" });
  return {
    ctx, notices, emit, footer: () => footer, busy: () => { idle = false; },
    cmd: (args: string) => command(args, ctx),
    request: (payload: Item = body) => emit("before_provider_request", { payload }) as Item | undefined,
    stream: (data: Item, provider = model.provider) => emit("provider_stream_event", { data, provider, api: model.api, model: model.id }),
    complete: (output: Item[]) => emit("provider_stream_event", {
      provider: model.provider, api: model.api, model: model.id, data: { type: "response.completed", response: { output } },
    }),
  };
}

test("/persistent toggles independently of the thinking level; invalid args and status never toggle", async () => {
  const pi = harness();
  assert.equal(pi.request(), undefined);
  await pi.cmd("invalid");
  await pi.cmd("status");
  assert.equal(pi.footer(), undefined);
  await pi.cmd("");
  assert.match(pi.footer()!, /待确认/);
  assert.ok(pi.request());
  assert.deepEqual(pi.emit("cache_warming_decision"), { action: "stop" });
  pi.complete([cutoff, call]);
  await pi.cmd("on");
  await pi.cmd("status");
  assert.match(pi.notices.at(-1)!, /2030-02-02T12:00:00Z/);
  await pi.cmd("off");
  assert.equal(pi.request(), undefined);
  assert.equal(pi.footer(), undefined);
  assert.equal(pi.emit("cache_warming_decision"), undefined);
  assert.equal(body.reasoning.effort, "max");
});

test("a compatible request needs no model, provider or adapter allowlist", async () => {
  const model = { id: "fixture-alias", provider: "custom", api: "custom-adapter" };
  const pi = harness(model);
  await pi.cmd("on");
  const sent = pi.request({ ...body, model: model.id });
  assert.equal(sent?.model, model.id);
  assert.deepEqual(sent?.tools, [{ type: "clock" }]);
  pi.complete([cutoff, call]);
  assert.match(pi.footer()!, /2030-/);
  pi.emit("model_select", { model: { ...model, id: "different" } });
  assert.equal(pi.footer(), undefined);
});

test("a Chat Completions body passes through without Responses fields", () => {
  const pi = harness({ ...target, api: "openai-completions" }, true);
  const chat = { model: target.id, messages: [], reasoning_effort: "high" };
  assert.equal(pi.request(chat), undefined);
  assert.deepEqual(chat, { model: target.id, messages: [], reasoning_effort: "high" });
  assert.equal(pi.footer(), undefined);
  assert.match(pi.notices.at(-1)!, /Responses/);
});

test("busy mode cannot be toggled; changing provider, session or branch disarms it", async () => {
  const pi = harness(target, true);
  pi.busy();
  await pi.cmd("off");
  assert.match(pi.notices.at(-1)!, /Esc/);
  assert.ok(pi.request());
  pi.emit("model_select", { model: { ...target, provider: "other" } });
  assert.equal(pi.request(), undefined);
  for (const reason of ["new", "resume", "fork", "reload"]) {
    const restarted = harness(target, true);
    restarted.emit("session_start", { reason });
    assert.equal(restarted.request(), undefined);
  }
  const switched = harness(target, true);
  switched.emit("session_tree");
  assert.equal(switched.request(), undefined);
});

test("only a matching stream confirms a deadline; tool results retain it, a new user turn does not", () => {
  const pi = harness(target, true);
  pi.request();
  pi.stream({ type: "response.completed", response: { output: [cutoff, call] } }, "other");
  assert.match(pi.footer()!, /待确认/);
  pi.complete([cutoff, call]);
  pi.request({ ...body, input: [call] });
  pi.complete([]);
  assert.match(pi.footer()!, /2030-/);
  pi.emit("before_agent_start", { messageType: "user" });
  assert.match(pi.footer()!, /待确认/);
  pi.request();
  pi.complete([]);
  assert.match(pi.footer()!, /未确认/);
});

test("an interrupted first stream cannot confirm the retry or leak replay items", () => {
  const pi = harness(target, true);
  pi.request();
  pi.stream({ type: "response.output_item.done", output_index: 0, item: cutoff });
  pi.stream({ type: "response.failed", response: { status: "failed" } });
  const retry = pi.request({ ...body, input: [call] });
  assert.deepEqual(retry!.input, [call]);
  pi.complete([call]);
  assert.match(pi.footer()!, /未确认/);
});

test("deadline expiry disables the mode and never requests a renewal", () => {
  const pi = harness(target, true);
  pi.request();
  pi.stream({ type: "response.incomplete", response: { incomplete_details: { reason: "reasoning_deadline_exceeded" } } });
  assert.equal(pi.footer(), undefined);
  assert.equal(pi.request(), undefined);
  assert.match(pi.notices.at(-1)!, /未自动续期/);
});

test("request rewrite is immutable and idempotent, removing only fixed effort settings", () => {
  const original = {
    ...body, truncation: "auto", reasoning_effort: "max", include: ["other"],
    reasoning: { effort: "high", summary: "auto", experimental: { another: true } },
    tools: [{ type: "function", name: "clock" }, { type: "clock" }],
    input: [
      { type: "configuration_update", reasoning: { effort: "max" } },
      { type: "configuration_update", reasoning: { effort: "low", summary: "auto" }, extra: 1 },
      { role: "user", content: "keep" },
    ],
  };
  const copy = structuredClone(original);
  const history = new Replay();
  const result = persistentRequest(original, history)!;
  assert.deepEqual(original, copy);
  assert.deepEqual(result, persistentRequest(result, history));
  assert.deepEqual(result.tools, original.tools);
  assert.deepEqual(result.include, ["other", "reasoning.encrypted_content"]);
  assert.ok(!("truncation" in result) && !("reasoning_effort" in result));
  assert.deepEqual(result.reasoning, { summary: "auto", experimental: { another: true, persistent: { deadline: "24h" } } });
  assert.deepEqual(result.input, [{ type: "configuration_update", reasoning: { summary: "auto" }, extra: 1 }, original.input[2]]);
});

test("unsupported requests pass through unmodified", () => {
  for (const payload of [undefined, {}, { ...body, messages: [] }, { ...body, model: "" },
    { ...body, store: true }, { ...body, conversation: "conv_1" }, { ...body, previous_response_id: "resp_1" },
    { ...body, background: true }, { ...body, stream: false }]) {
    assert.equal(persistentRequest(payload, new Replay()), undefined);
  }
});

test("replay follows the live transcript, not deleted messages or old tool arguments", () => {
  const replay = new Replay();
  const changed = { ...call, arguments: '{"path":"new"}' };
  replay.remember([cutoff, call]);
  assert.deepEqual(replay.restore([changed]), [cutoff, changed]);
  assert.deepEqual(replay.restore([cutoff, changed]), [cutoff, changed]);
  assert.deepEqual(replay.restore([]), []);
  assert.deepEqual(replay.restore([call]), [call]);
});

test("done events fill gaps in partial terminal output, preserving order and authoritative encrypted data", () => {
  const stream = new ResponseStream();
  const reasoning = { type: "reasoning", id: "rs_1" };
  const encrypted = { ...reasoning, encrypted_content: "opaque" };
  for (const [output_index, item] of [cutoff, reasoning, call].entries()) {
    stream.accept({ type: "response.output_item.done", output_index, item });
  }
  const result = stream.accept({ type: "response.completed", response: { output: [encrypted, call] } });
  assert.deepEqual(result?.output, [cutoff, encrypted, call]);
});

test("out-of-order done events are indexed when the terminal output is empty", () => {
  const stream = new ResponseStream();
  stream.accept({ type: "response.output_item.done", output_index: 1, item: call });
  stream.accept({ type: "response.output_item.done", output_index: 0, item: cutoff });
  assert.deepEqual(stream.accept({ type: "response.completed", response: {} })?.output, [cutoff, call]);
});
