// 分叉、草稿与结束三个端点的错误映射。
//
// 会话可访问性（404 / 410）与状态冲突（409）在三个端点上完全一致，集中在这里
// 映射，避免每个路由各写一份而出现码值不一致。

import type { ServerResponse } from "node:http";

import {
  ConversationArchivedError,
  ConversationBusyError,
  ConversationNotFoundError,
} from "../domain/conversation.js";
import {
  ConversationArchivingError,
  ConversationClosedError,
  ConversationForkAnchorError,
  ConversationForkDepthError,
  ConversationHasOpenChildError,
  ConversationNotChildError,
  ConversationNotRootError,
  ConversationReturnTextError,
  ConversationReturnTextTooLargeError,
  ConversationRevisionConflictError,
  ConversationSummaryTimeoutError,
  ConversationSummaryTooLargeError,
  ConversationSummaryUnavailableError,
} from "../domain/conversation-fork.js";
import {
  writeConversationClosed,
  writeConversationNotFound,
  writeHttpError,
} from "./http-response.js";

/**
 * 写入会话访问错误；返回 true 表示已经写出响应，调用方直接结束。
 *
 * `ConversationClosedError` 带结束状态与最近可访问上级，写成 410 供前端跳转。
 */
export function writeConversationAccessError(
  response: ServerResponse,
  error: unknown,
): boolean {
  if (error instanceof ConversationNotFoundError) {
    writeConversationNotFound(response);
    return true;
  }
  if (error instanceof ConversationClosedError) {
    writeConversationClosed(response, {
      state: error.state,
      redirectId: error.redirectId,
      archived: error.archived,
    });
    return true;
  }
  return false;
}

/**
 * 写入分叉与结束的状态冲突；返回 true 表示已经写出响应。
 *
 * 冲突一律 409，参数与锚点问题 400，文本或输入超限 413，草稿超时 504。
 */
export function writeConversationForkError(
  response: ServerResponse,
  error: unknown,
): boolean {
  if (writeConversationAccessError(response, error)) return true;
  if (error instanceof ConversationForkAnchorError) {
    writeHttpError(response, {
      status: 400,
      code: "FORK_ANCHOR_INVALID",
      message: "The fork position is not available in this conversation.",
    });
    return true;
  }
  if (error instanceof ConversationForkDepthError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_FORK_TOO_DEEP",
      message: error.message,
    });
    return true;
  }
  if (error instanceof ConversationReturnTextError) {
    writeHttpError(response, {
      status: 400,
      code: "INVALID_REQUEST",
      message:
        "A return needs non-empty text, and a discard must not carry text.",
    });
    return true;
  }
  if (error instanceof ConversationReturnTextTooLargeError) {
    writeHttpError(response, {
      status: 413,
      code: "CONVERSATION_RETURN_TOO_LARGE",
      message: error.message,
    });
    return true;
  }
  if (error instanceof ConversationSummaryTooLargeError) {
    writeHttpError(response, {
      status: 413,
      code: "CONVERSATION_SUMMARY_TOO_LARGE",
      message: "The child conversation is too large to summarize.",
    });
    return true;
  }
  if (error instanceof ConversationSummaryTimeoutError) {
    writeHttpError(response, {
      status: 504,
      code: "CONVERSATION_SUMMARY_TIMEOUT",
      message: "Generating the summary draft timed out.",
      retryable: true,
    });
    return true;
  }
  if (error instanceof ConversationSummaryUnavailableError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_SUMMARY_UNAVAILABLE",
      message: error.message,
    });
    return true;
  }
  if (error instanceof ConversationNotChildError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_NOT_CHILD",
      message: "Only a child conversation can be finished.",
    });
    return true;
  }
  if (error instanceof ConversationNotRootError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_NOT_ROOT",
      message: "Only a root conversation can be archived or deleted.",
    });
    return true;
  }
  if (error instanceof ConversationHasOpenChildError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_HAS_OPEN_CHILD",
      message: "Finish the open child conversation first.",
    });
    return true;
  }
  if (error instanceof ConversationRevisionConflictError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_REVISION_CONFLICT",
      message: "The conversation changed since it was read.",
    });
    return true;
  }
  if (error instanceof ConversationArchivingError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_ARCHIVING",
      message: "The conversation is being archived.",
      retryable: true,
    });
    return true;
  }
  if (error instanceof ConversationBusyError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_BUSY",
      message: "Conversation already has an active run.",
    });
    return true;
  }
  if (error instanceof ConversationArchivedError) {
    writeHttpError(response, {
      status: 409,
      code: "CONVERSATION_ARCHIVED",
      message: "Conversation is archived.",
    });
    return true;
  }
  return false;
}
