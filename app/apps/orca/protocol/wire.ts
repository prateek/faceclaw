/**
 * The parts of Orca's structured-session contract this client reads and
 * writes. Shapes follow src/shared/agent-session/ and
 * src/shared/rpc-contract/structured-agent-session/ in stablyai/orca.
 */
import { sha256 } from "@noble/hashes/sha256";
import { hex } from "@scure/base";
import { LostReply, NotSent, RpcError } from "./rpc";

export type Payload = { head: string; byteLength: number; digest?: string; truncated: boolean };
export type Option = { id: string; label: string; description?: string; intent?: "allow_once" | "allow_always" | "reject_once" | "reject_always"; sessionOnly?: boolean };
export type Question = { id: string; question: string; header?: string; multiSelect?: boolean; options: Option[]; freeTextQuestionId?: string };
export type Resolution = { state: "pending" | "resolved" | "cancelled"; selectedOptionId: string | null; resolvedByDevice?: { kind?: string; label?: string } };
export type Answer = { questionId: string; optionIds: string[]; other?: string };

export type ItemBody =
  | { kind: "message"; role: string; blocks: { type: string; text?: string }[]; from?: { name?: string } }
  | { kind: "tool-call"; name: string; input: any; state: string; exitCode?: number; endedAs?: string; output?: Payload }
  | { kind: "diff"; path: string; paths?: string[]; patch: Payload }
  | { kind: "approval"; title: string; detail: string | null; description?: string; decisionReason?: string; blockedPath?: string; subject?: any; options: Option[]; resolution: Resolution }
  | { kind: "question"; question: string; options: Option[]; questions?: Question[]; resolution: Resolution }
  | { kind: "status"; text: string; tone?: string }
  | { kind: "turn"; turnId: string; state: "running" | "completed" | "interrupted" | "failed"; outcome?: string; userItemId?: string };

export type JournalItem = {
  itemId: string; revision: number; sequence: number; sequenceIndex?: number; observedAt?: number;
  shortened?: boolean; body: ItemBody; turnScope?: { kind: string; turnItemId?: string };
};
export type Submission = { clientMessageId: string; dispatchState: "pending" | "accepted" | "rejected" | "unknown"; providerItemId: string | null; reason: string | null; queuedMessageId?: string };
export type QueuedMessage = { messageId: string; position: number; state: string; body?: { blocks?: { type: string; text?: string }[] } };
export type RunningTurn = { turnId: string; state: string };

/** Orca's operation id: a 13-digit time and 32 hex digits. The host rejects any other form. */
export function operationId(now = Date.now(), random: () => string = () => crypto.randomUUID()): string {
  return `${now}-${random().replace(/-/g, "")}`;
}

/** Fields first sorted, then hashed: the host recomputes this and refuses a write whose hash differs. */
export function mutationParams(domain: string, sessionId: string, fence: number, fields: object, id: string) {
  const canonical = JSON.stringify({ method: domain, sessionId, fields }, (_, value) =>
    !value || typeof value !== "object" || Array.isArray(value) ? value
      : Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])));
  return {
    envelope: { sessionId, expectedRuntimeFence: fence, clientOperationId: id,
      payloadFingerprint: hex.encode(sha256(new TextEncoder().encode(canonical))) },
    ...fields,
  };
}

/** How a write ended, as far as this phone can prove. */
export type WriteOutcome =
  | { kind: "done"; value: any }
  /** The host answered that it did not do this. */
  | { kind: "refused"; code: string; message: string; details?: any }
  /** Nothing left this phone. */
  | { kind: "not-sent" }
  /** It may have happened. Only a read of the host's own record can say. */
  | { kind: "unknown"; message: string };

/** Refusals that say the host cannot tell what became of the operation, rather than that it did nothing. */
const UNSETTLED_CODES = new Set(["agent_session_operation_unknown", "agent_session_operation_expired", "agent_session_operation_conflict"]);
/** RPC failures raised before a method body runs. Any other code can follow a write that already landed. */
const BEFORE_RUN_CODES = new Set(["method_not_found", "method_not_supported", "invalid_argument", "unauthorized", "forbidden"]);

function refusal(code: string, message: string, details?: any): WriteOutcome {
  if (UNSETTLED_CODES.has(code) && details?.reason !== "rewindUnconfirmed") return { kind: "unknown", message };
  return { kind: "refused", code, message, details };
}

export async function settle(call: Promise<any>): Promise<WriteOutcome> {
  try {
    const reply = await call;
    if (reply?.ok === false) return refusal(String(reply.refusal?.code ?? "unknown"), String(reply.refusal?.message ?? ""), reply.refusal?.details);
    return { kind: "done", value: reply?.ok === true && "value" in reply ? reply.value : reply };
  } catch (error) {
    if (error instanceof NotSent) return { kind: "not-sent" };
    if (error instanceof RpcError) {
      const wire = error.data?.refusal;
      if (wire?.code) return refusal(String(wire.code), error.detail, wire.details);
      if (BEFORE_RUN_CODES.has(error.code)) return { kind: "refused", code: error.code, message: error.detail };
      return { kind: "unknown", message: error.detail || error.code };
    }
    return { kind: "unknown", message: error instanceof LostReply ? "No answer from this computer" : "The answer could not be read" };
  }
}

export function messageText(blocks: readonly { type: string; text?: string }[] | undefined): string {
  return (blocks ?? []).map((block) => block.type === "text" ? block.text ?? "" : `[${block.type}]`).join("\n").trim();
}

export function isRequest(body: ItemBody): body is Extract<ItemBody, { kind: "approval" | "question" }> {
  return body.kind === "approval" || body.kind === "question";
}
