import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { API, MODEL, Replay, ResponseStream, isItem, persistentRequest } from "./responses.ts";

const STATUS = "astra-persistent";
const REQUIREMENTS = `需要 ${MODEL} 和 ${API}（/v1/responses）。`;

type Mode = {
  provider: string;
  history: Replay;
  stream?: { events: ResponseStream; preview?: string };
  deadline?: string;
  unconfirmed?: boolean;
};

function notify(ctx: ExtensionContext, text: string, warning = false) {
  if (ctx.hasUI) ctx.ui.notify(text, warning ? "warning" : "info");
  else if (warning) console.error(`[astra-persistent] ${text}`);
}

function supported(model: ExtensionContext["model"]) {
  return model?.id === MODEL && model.api === API;
}

function deadlineOf(item: unknown): string | undefined {
  if (!isItem(item) || item.type !== "reasoning_deadline" || typeof item.deadline !== "string") return;
  const time = Date.parse(item.deadline);
  if (Number.isFinite(time)) return new Date(time).toISOString().replace(".000Z", "Z");
}

export default function astraPersistent(pi: ExtensionAPI) {
  // Opt-in is local to this runtime and provider. No settings, prompts, or
  // thinking levels are modified, and no transcript is written by this plugin.
  let mode: Mode | undefined;

  function status() {
    if (!mode) return "persistent · off";
    const deadline = mode.stream?.preview ?? mode.deadline;
    if (deadline) return `persistent · ${deadline}`;
    return mode.unconfirmed ? "persistent · 未确认" : "persistent · 24h 待确认";
  }

  function render(ctx: ExtensionContext) {
    if (ctx.hasUI) ctx.ui.setStatus(STATUS, mode ? status() : undefined);
  }

  function disable(ctx: ExtensionContext) {
    mode = undefined;
    render(ctx);
  }

  function enable(ctx: ExtensionContext) {
    if (!ctx.model || !supported(ctx.model)) {
      notify(ctx, `未开启 persistent：${REQUIREMENTS}`, true);
      return;
    }
    if (!mode) mode = { provider: ctx.model.provider, history: new Replay() };
    render(ctx);
    notify(ctx, `${status()}。开启期间覆盖固定思考档位，可能增加耗时和费用。`);
  }

  pi.registerFlag("persistent", {
    type: "boolean",
    default: false,
    description: "Request GPT-6.3 Astra persistent reasoning (24h, OpenAI Responses only)",
  });

  pi.registerCommand("persistent", {
    description: "GPT-6.3 Astra 持久推理：/persistent [on|off|status]",
    getArgumentCompletions(prefix) {
      const values = ["on", "off", "status"].filter(v => v.startsWith(prefix));
      return values.length ? values.map(value => ({ value, label: value })) : null;
    },
    async handler(args, ctx) {
      const cmd = args.trim().toLowerCase() || (mode ? "off" : "on");
      if (cmd === "status") {
        notify(ctx, supported(ctx.model) ? status() : `${status()}。${REQUIREMENTS}`);
      } else if (cmd !== "on" && cmd !== "off") {
        notify(ctx, "用法：/persistent [on|off|status]", true);
      } else if (!ctx.isIdle()) {
        notify(ctx, "请在本轮结束或按 Esc 中止后切换 persistent。", true);
      } else if (cmd === "on") {
        enable(ctx);
      } else {
        disable(ctx);
        notify(ctx, status());
      }
    },
  });

  pi.on("session_start", (event, ctx) => {
    disable(ctx);
    if (event.reason === "startup" && pi.getFlag("persistent") === true) enable(ctx);
  });
  pi.on("session_tree", (_, ctx) => disable(ctx));
  pi.on("model_select", ({ model }, ctx) => {
    if (mode && (!supported(model) || model.provider !== mode.provider)) disable(ctx);
  });
  pi.on("cache_warming_decision", () => {
    if (mode) return { action: "stop" };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!mode || event.messageType !== "user") return;
    // A new user turn may have a new deadline. Tool continuations do not
    // trigger this event; keep their previous server-confirmed cutoff.
    mode.deadline = undefined;
    mode.unconfirmed = false;
    render(ctx);
  });

  // A streaming deadline is useful immediately, but is not a confirmed part
  // of the next request's history until the response has completed.
  function discardStream(ctx: ExtensionContext) {
    if (!mode?.stream) return;
    mode.stream = undefined;
    render(ctx);
  }

  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "assistant") discardStream(ctx);
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!mode) return;
    discardStream(ctx);
    if (!supported(ctx.model) || ctx.model?.provider !== mode.provider) return;
    const request = persistentRequest(payload, mode.history);
    if (!request) {
      notify(ctx, "非 Astra 无状态 Responses 流式请求，未改写请求。", true);
      return;
    }
    mode.stream = { events: new ResponseStream() };
    return request;
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (!mode?.stream || event.provider !== mode.provider || event.api !== API || event.model !== MODEL) return;
    const data = event.data;
    if (!isItem(data)) return;
    if (data.type === "response.failed" || data.type === "error") {
      discardStream(ctx);
      return;
    }
    if (data.type === "response.created" && mode.stream.preview) {
      mode.stream.preview = undefined;
      render(ctx);
    }
    if (data.type === "response.output_item.done") {
      const deadline = deadlineOf(data.item);
      if (deadline) {
        mode.stream.preview = deadline;
        render(ctx);
      }
    }
    const result = mode.stream.events.accept(data);
    if (!result) return;
    mode.stream = undefined;
    if (result.expired) {
      disable(ctx);
      notify(ctx, "持久推理已到期，已关闭，未自动续期。", true);
      return;
    }
    if (!result.completed) {
      render(ctx);
      return;
    }
    mode.history.remember(result.output);
    for (const item of result.output) mode.deadline = deadlineOf(item) ?? mode.deadline;
    if (!mode.deadline && !mode.unconfirmed) {
      mode.unconfirmed = true;
      notify(ctx, "未收到 reasoning_deadline，无法确认服务端是否启用了持久推理。", true);
    }
    render(ctx);
  });
}
