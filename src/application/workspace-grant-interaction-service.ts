import { realpath, stat } from "node:fs/promises";
import { Inject, Injectable } from "@nestjs/common";
import type { HostFilePicker } from "../infrastructure/host-file-picker.js";
import { HOST_FILE_PICKER, INTERACTION_BROKER } from "../nest/tokens.js";
import type { InteractionBroker } from "./interaction-broker.js";

type WorkspaceGrantErrorCode =
  | "HOST_FILE_PICKER_UNAVAILABLE" | "HOST_FILE_PICKER_FAILED" | "HOST_FILE_PICKER_CANCELLED"
  | "INTERACTION_NOT_FOUND" | "INTERACTION_GONE" | "INTERACTION_KIND_MISMATCH"
  | "WORKSPACE_GRANT_SELECTION_INVALID" | "WORKSPACE_GRANT_SELECTION_MISMATCH"
  | "INTERACTION_RESPONSE_CONFLICT";

export class WorkspaceGrantInteractionError extends Error {
  constructor(readonly code: WorkspaceGrantErrorCode, readonly reason?: "not_file") {
    super(code);
  }
}

@Injectable()
export class WorkspaceGrantInteractionService {
  constructor(
    @Inject(INTERACTION_BROKER) private readonly broker: InteractionBroker,
    @Inject(HOST_FILE_PICKER) private readonly picker: HostFilePicker | undefined,
  ) {}

  async selectFile(interactionId: string, signal?: AbortSignal) {
    if (!this.picker) throw new WorkspaceGrantInteractionError("HOST_FILE_PICKER_UNAVAILABLE");
    const inspected = this.broker.inspect(interactionId);
    if (inspected.status === "not_found") throw new WorkspaceGrantInteractionError("INTERACTION_NOT_FOUND");
    if (inspected.status === "gone") throw new WorkspaceGrantInteractionError("INTERACTION_GONE");
    if (inspected.interaction.kind !== "workspace_grant") {
      throw new WorkspaceGrantInteractionError("INTERACTION_KIND_MISMATCH");
    }

    const selection = await this.picker.pickFile(signal).catch(() => {
      throw new WorkspaceGrantInteractionError("HOST_FILE_PICKER_FAILED");
    });
    if (selection.status === "cancelled") throw new WorkspaceGrantInteractionError("HOST_FILE_PICKER_CANCELLED");

    let selectedPath: string;
    let isFile: boolean;
    try {
      selectedPath = await realpath(selection.path);
      isFile = (await stat(selectedPath)).isFile();
    } catch {
      throw new WorkspaceGrantInteractionError("WORKSPACE_GRANT_SELECTION_INVALID");
    }
    if (!isFile) throw new WorkspaceGrantInteractionError("WORKSPACE_GRANT_SELECTION_INVALID", "not_file");
    if (selectedPath !== inspected.interaction.canonicalPath) {
      throw new WorkspaceGrantInteractionError("WORKSPACE_GRANT_SELECTION_MISMATCH");
    }

    signal?.throwIfAborted();
    const result = this.broker.resolve(interactionId, { decision: "approve", selectedPath });
    if (result.status === "accepted" || result.status === "idempotent") {
      return { interactionId, status: result.status };
    }
    if (result.status === "gone") throw new WorkspaceGrantInteractionError("INTERACTION_GONE");
    throw new WorkspaceGrantInteractionError("INTERACTION_RESPONSE_CONFLICT");
  }
}
