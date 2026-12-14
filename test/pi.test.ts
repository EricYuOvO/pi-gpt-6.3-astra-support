import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { format as formatUrl } from "node:url";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { Item } from "../src/responses.ts";

// Exercise the installed Pi CLI, its real Responses serializer and the read tool.
// Only a loopback server and an isolated fixture directory are used.
const root = resolve(import.meta.dirname, "..");
const model = "gpt-6.3-astra";
const run = promisify(execFile);
const deadline = { type: "reasoning_deadline", id: "rd_1", deadline: "2030-02-02T12:00:00Z", reason: "activated" };
const message = (id: string, text: string, phase: string) => ({
  type: "message", id, status: "completed", role: "assistant", phase,
  content: [{ type: "output_text", text, annotations: [] }],
});
const call = (n: number) => ({
  type: "function_call", status: "completed", id: `fc_${n}`, call_id: `call_${n}`,
  name: "read", arguments: `{ "path": "fixture-${n}.txt" }`,
});
const turns: Item[][] = [
  [
    deadline,
    { type: "current_time_reminder", id: "ctr_1", current_time: "2030-02-01T12:00:00Z" },
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-test-data" },
    message("msg_1", "Checking.", "commentary"),
    { type: "clock_call", id: "cc_1", call_id: "clock_1" },
    { type: "clock_call_output", id: "cco_1", call_id: "clock_1", output: "2030-02-01T12:01:00Z" },
    call(1),
  ],
  [call(2), { type: "current_time_reminder", id: "ctr_2", current_time: "2030-02-01T12:03:00Z" }],
  [message("msg_2", "fixture complete", "final_answer")],
];

function respond(res: ServerResponse, index: number, output: Item[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  let sequence = 0;
  function send(type: string, data: Item) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`);
  }
  const response = { id: `resp_${index}`, model, object: "response" };
  send("response.created", { response: { ...response, status: "in_progress", output: [] } });
  output.forEach((item, output_index) => {
    send("response.output_item.added", { output_index, item });
    // Some servers backfill encrypted_content only on response.completed.
    const done = item.type === "reasoning" ? { ...item, encrypted_content: undefined } : item;
    send("response.output_item.done", { output_index, item: done });
  });
  send("response.completed", { response: { ...response, status: "completed", output } });
  res.end("data: [DONE]\n\n");
}

type Request = { model: string; stream: boolean; store: boolean; reasoning: Item; tools: Item[]; input: Item[]; include: string[] };
async function exercise(enabled: boolean, outputs: Item[][] | "reject") {
  const modelId = outputs === "reject" ? "fixture-alias" : model;
  const cwd = await mkdtemp(join(tmpdir(), "pi-astra-test-"));
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(400).end("Unexpected request");
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const index = requests.push(JSON.parse(body)) - 1;
    if (outputs === "reject") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: {
        type: "invalid_request_error", code: "unsupported_parameter",
        param: "reasoning.experimental.persistent",
        message: "Fixture model does not support persistent reasoning",
      } }));
      return;
    }
    const output = outputs[index];
    if (output) respond(res, index, output);
    else res.writeHead(400).end("Unexpected request");
  });
  try {
    server.listen(0, "localhost");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const provider = {
      api: "openai-responses",
      baseUrl: formatUrl({ protocol: "http:", hostname: address.address, port: address.port, pathname: "/v1" }),
      apiKey: randomUUID(), // Single-use dummy value for the isolated Pi profile.
      models: [{ id: modelId, reasoning: true, thinkingLevelMap: { off: null, minimal: null, max: "max" },
        compat: { supportsMidConvoEffort: true } }],
    };
    await writeFile(join(cwd, "models.json"), JSON.stringify({ providers: { fixture: provider } }));
    for (const n of [1, 2]) await writeFile(join(cwd, `fixture-${n}.txt`), `result-${n}`);
    const pi = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
    const { bin } = JSON.parse(await readFile(join(pi, "package.json"), "utf8"));
    const child = run(process.execPath, [
      join(pi, bin.pi), "--offline", "--agent-dir", cwd, "--no-session", "--no-approve",
      "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "-e", root,
      "--model", `fixture/${modelId}`, "--thinking", "high", "--tools", "read",
      ...(enabled ? ["--persistent"] : []), "-p", "Check fixtures",
    ], { cwd, timeout: 20_000, env: { PATH: process.env.PATH, HOME: cwd, PI_OFFLINE: "1", NO_COLOR: "1" } });
    // Print mode consumes piped stdin before the first prompt. execFile leaves
    // this pipe open until the parent explicitly signals EOF.
    child.child.stdin?.end();
    if (outputs === "reject") {
      let stderr = "";
      await assert.rejects(child, (error: unknown) => {
        assert.ok(error instanceof Error && "stderr" in error && "code" in error);
        assert.ok(typeof error.code === "number" && error.code !== 0);
        stderr = String(error.stderr);
        return true;
      });
      return { requests, stderr };
    }
    const { stdout, stderr } = await child;
    assert.match(stdout, /fixture complete/);
    assert.equal(requests.length, outputs.length, stderr);
    return { requests, stderr };
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(cwd, { recursive: true, force: true });
  }
}

test("Pi CLI: two actual tool continuations keep the exact ordered output, without renewal", async () => {
  const { requests, stderr } = await exercise(true, turns);
  assert.doesNotMatch(stderr, /未收到|未开启|未改写|extension error/i);
  for (const req of requests) {
    assert.equal(req.model, model);
    assert.equal(req.stream, true);
    assert.equal(req.store, false);
    assert.equal("effort" in req.reasoning, false);
    assert.deepEqual(req.reasoning.experimental, { persistent: { deadline: "24h" } });
    assert.ok(req.include.includes("reasoning.encrypted_content"));
    assert.deepEqual(req.tools.filter(t => t.type === "clock"), [{ type: "clock" }]);
    assert.ok(req.tools.some(t => t.name === "read"));
    assert.ok(req.input.every(i => i.type !== "configuration_update"));
  }
  for (const n of [1, 2]) {
    const expected = [...requests[n - 1]!.input, ...turns[n - 1]!];
    const next = requests[n]!.input;
    assert.deepEqual(next.slice(0, -1), expected);
    assert.equal(next.at(-1)?.type, "function_call_output");
    assert.equal(next.at(-1)?.call_id, `call_${n}`);
    assert.match(JSON.stringify(next.at(-1)?.output), new RegExp(`result-${n}`));
    assert.equal(next.filter(i => i.type === "reasoning_deadline").length, 1);
  }
});

test("Pi CLI: disabled by default, with Pi's native effort updates left untouched", async () => {
  const { requests } = await exercise(false, [turns[2]!]);
  const req = requests[0]!;
  assert.ok(req.reasoning.effort);
  assert.equal(req.reasoning.experimental, undefined);
  assert.ok(req.input.some(i => i.type === "configuration_update"));
  assert.ok(req.tools.every(t => t.type !== "clock"));
});

test("Pi CLI: an alias reaches the server and HTTP 400 is shown without fallback", async () => {
  const { requests, stderr } = await exercise(true, "reject");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.model, "fixture-alias");
  assert.deepEqual(requests[0]!.reasoning.experimental, { persistent: { deadline: "24h" } });
  assert.match(stderr, /Fixture model does not support persistent reasoning/);
  assert.doesNotMatch(stderr, /未收到 reasoning_deadline/);
});

test("Pi CLI: warns on stderr if a gateway silently ignores the new option", async () => {
  const { stderr } = await exercise(true, [turns[2]!]);
  assert.match(stderr, /未收到 reasoning_deadline/);
});
