import { Inject, Injectable } from "@nestjs/common";
import { validateAttachments, type AttachmentRequest } from "../attachments.js";
import { RunAlreadyAcceptedError, SteeringQueueFullError, type ConversationView } from "../domain/conversation.js";
import { ServerResourceCleanup } from "../nest/server-resource-cleanup.js";
import { CONVERSATION_STORE, SUPPORTS_IMAGE_INPUT } from "../nest/tokens.js";
import type { ConversationStore } from "./conversation-store.js";
import { RunRegistry, RUN_CANCELLED_BY_REQUEST } from "./run-registry.js";
import { RunSteeringQueue } from "./run-steering-queue.js";

export interface StartRunInput {
  readonly input: string;
  readonly idempotencyKey?: string;
  readonly maxSteps?: number;
  readonly attachments?: readonly AttachmentRequest[];
}

type RunControlErrorCode =
  | "SERVER_SHUTTING_DOWN" | "IMAGE_INPUT_UNSUPPORTED"
  | "NOT_FOUND" | "RUN_NOT_ACTIVE" | "SUB_AGENT_NOT_FOUND"
  | "STEERING_UNAVAILABLE" | "CONVERSATION_ARCHIVED" | "CONVERSATION_IDLE"
  | "STEERING_RUN_MISMATCH" | "STEERING_QUEUE_FULL"
  | "RUN_STREAM_NOT_REPLAYABLE" | "RUN_STREAM_ENDED";

export class RunControlError extends Error {
  constructor(readonly code: RunControlErrorCode, readonly reason?: "ended") {
    super(code);
  }
}

@Injectable()
export class RunControlService {
  constructor(
    private readonly registry: RunRegistry,
    @Inject(CONVERSATION_STORE) private readonly store: ConversationStore | undefined,
    @Inject(RunSteeringQueue) private readonly queue: RunSteeringQueue | undefined,
    @Inject(SUPPORTS_IMAGE_INPUT) private readonly supportsImages: boolean,
    private readonly cleanup: ServerResourceCleanup,
  ) {}

  async start(conversation: ConversationView, command: StartRunInput) {
    if (this.cleanup.isClosing) throw new RunControlError("SERVER_SHUTTING_DOWN");
    const conversationId = conversation.id;
    if (command.idempotencyKey !== undefined) {
      const existing = this.store?.findIdempotentRun(conversationId, command.idempotencyKey);
      if (existing !== undefined) throw new RunAlreadyAcceptedError(conversationId, existing);
    }

    const { attachments, ...input } = command;
    if (!attachments) return this.registry.start({ ...input, conversationId });
    if (!this.supportsImages) throw new RunControlError("IMAGE_INPUT_UNSUPPORTED");
    const validated = await validateAttachments(attachments);
    // 校验期间可能已经执行 cancelAll，检查之后须同步登记。
    if (this.cleanup.isClosing) throw new RunControlError("SERVER_SHUTTING_DOWN");
    return this.registry.start({ ...input, conversationId, attachments: validated });
  }

  cancel(conversation: ConversationView, runId: string) {
    if (!this.registry.getByConversation(conversation.id, runId)) {
      const status = findRunStatus(conversation, runId);
      throw new RunControlError("RUN_NOT_ACTIVE", status === "running" ? undefined : "ended");
    }
    if (this.registry.cancel(runId, RUN_CANCELLED_BY_REQUEST) === "not_found") {
      throw new RunControlError("RUN_NOT_ACTIVE", "ended");
    }
    return { runId, status: "cancelling" as const };
  }

  cancelChild(conversation: ConversationView, parentRunId: string, childRunId: string) {
    if (this.registry.getByConversation(conversation.id, parentRunId)) {
      const result = this.registry.cancelChild(parentRunId, childRunId);
      if (result !== "not_found") return result;
    }
    const parent = conversation.turns.flatMap(turn => turn.runs).find(run => run.id === parentRunId);
    const child = parent?.subAgentRuns.find(run => run.id === childRunId);
    if (!child) throw new RunControlError("SUB_AGENT_NOT_FOUND");
    return { runId: child.id, status: child.status };
  }

  assertSteeringAvailable(): void {
    this.steeringDependencies();
  }

  private steeringDependencies() {
    if (!this.store || !this.queue) throw new RunControlError("STEERING_UNAVAILABLE");
    return { store: this.store, queue: this.queue };
  }

  steer(conversation: ConversationView, command: { runId: string; input: string }) {
    const { store, queue } = this.steeringDependencies();
    if (conversation.archived) throw new RunControlError("CONVERSATION_ARCHIVED");
    const runId = store.getActiveRunId(conversation.id);
    if (runId === undefined) throw new RunControlError("CONVERSATION_IDLE");
    if (runId !== command.runId) throw new RunControlError("STEERING_RUN_MISMATCH");
    try {
      const seq = queue.enqueue(runId, command.input);
      return { runId, seq, status: "queued" as const };
    } catch (error) {
      if (error instanceof SteeringQueueFullError) throw new RunControlError("STEERING_QUEUE_FULL");
      throw error;
    }
  }

  inspectReplay(conversation: ConversationView, runId: string): void {
    if (this.registry.getByConversation(conversation.id, runId)) return;
    const status = findRunStatus(conversation, runId);
    throw new RunControlError(status === "running" ? "RUN_STREAM_NOT_REPLAYABLE" : "RUN_STREAM_ENDED");
  }
}

function findRunStatus(conversation: ConversationView, runId: string) {
  for (const turn of conversation.turns) {
    for (const run of turn.runs) {
      if (run.id === runId) return run.status;
    }
  }
  throw new RunControlError("NOT_FOUND");
}
