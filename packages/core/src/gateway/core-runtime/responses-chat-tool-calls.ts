import { isRecord } from "@ccr/core/gateway/internal/value";

type ChatRelayState = {
  created: number;
  id: string;
  model: string;
};

type CompletedToolCall = {
  position: number;
  id: string;
  name: string;
  arguments: string;
};

const completedCallsByRelay = new WeakMap<ChatRelayState, Map<string, CompletedToolCall>>();

/** Supplies Chat Completions tool deltas while the gateway converts the text and usage. */
export function forwardResponsesChatToolCalls(
  state: ChatRelayState,
  event: Record<string, unknown>,
  convert: (event: Record<string, unknown>) => string[]
): string[] {
  if (event.type === "response.output_item.done") {
    const calls = completedCallsByRelay.get(state) ?? new Map<string, CompletedToolCall>();
    if (collectCall(calls, event.item, event.output_index)) completedCallsByRelay.set(state, calls);
    return convert(event);
  }
  if (event.type !== "response.completed" || !isRecord(event.response)) return convert(event);

  const response = event.response;
  const calls = completedCallsByRelay.get(state) ?? new Map<string, CompletedToolCall>();
  completedCallsByRelay.delete(state);
  if (response.finish_reason && response.finish_reason !== "stop" && response.finish_reason !== "tool_calls") {
    return convert(event);
  }
  if (Array.isArray(response.output)) {
    response.output.forEach((item, index) => collectCall(calls, item, index));
  }
  if (!calls.size) return convert(event);

  const frames = convert({ ...event, response: { ...response, finish_reason: "tool_calls" } });
  if (!frames.length) return frames;
  const toolCalls = [...calls.values()].sort((left, right) => left.position - right.position).map((call, index) => ({
    index,
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: call.arguments }
  }));
  const chunk = {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta: { tool_calls: toolCalls } }]
  };
  frames.splice(frames.length - 1, 0, `data: ${JSON.stringify(chunk)}\n\n`);
  return frames;
}

function collectCall(calls: Map<string, CompletedToolCall>, item: unknown, position: unknown): boolean {
  if (!isRecord(item) || item.type !== "function_call" ||
    (item.status !== undefined && item.status !== "completed") ||
    typeof item.name !== "string" || !item.name || typeof item.arguments !== "string") {
    return false;
  }
  const id = typeof item.call_id === "string" && item.call_id ? item.call_id : item.id;
  if (typeof id !== "string" || !id) return false;
  calls.set(id, {
    position: typeof position === "number" && Number.isInteger(position) && position >= 0 ? position : calls.size,
    id,
    name: item.name,
    arguments: item.arguments
  });
  return true;
}
