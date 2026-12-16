import { describe, expect, it } from "vitest";

import {
  anchorForSeq,
  buildThreadItems,
  chainAncestors,
  chainIndexOf,
  openDescendant,
  splitThreadHistory,
} from "./conversation-tree";
import type { ConversationChainEntry } from "./run-client";

function chain(ids: readonly string[]): ConversationChainEntry[] {
  return ids.map((id, index) => ({
    id,
    title: id,
    forkSeq: index === 0 ? null : index,
  }));
}

describe("openDescendant", () => {
  it("returns the deepest open leaf, not the next layer", () => {
    const entries = chain(["a", "b", "c", "d"]);

    expect(openDescendant(entries, "a")?.id).toBe("d");
    expect(openDescendant(entries, "b")?.id).toBe("d");
    expect(openDescendant(entries, "c")?.id).toBe("d");
  });

  it("returns null when the current layer is the open leaf", () => {
    expect(openDescendant(chain(["a", "b", "c"]), "c")).toBeNull();
    expect(openDescendant(chain(["a"]), "a")).toBeNull();
  });

  it("treats an unknown id as the last layer", () => {
    // chainIndexOf 找不到时按最后一项处理，这里同样没有更深的开放后代。
    expect(openDescendant(chain(["a", "b"]), "missing")).toBeNull();
  });
});

describe("chain helpers", () => {
  it("lists ancestors from the root", () => {
    const entries = chain(["a", "b", "c"]);

    expect(chainAncestors(entries, "c").map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(chainAncestors(entries, "a")).toEqual([]);
  });

  it("falls back to the last layer for an unknown id", () => {
    expect(chainIndexOf(chain(["a", "b"]), "missing")).toBe(1);
  });
});

describe("anchorForSeq", () => {
  const anchors = [
    { seq: 1, text: "a1" },
    { seq: 3, text: "a2" },
  ];

  it("finds the anchor at the given seq", () => {
    expect(anchorForSeq(anchors, 3)?.text).toBe("a2");
  });

  it("returns undefined for null or unknown seqs", () => {
    expect(anchorForSeq(anchors, null)).toBeUndefined();
    expect(anchorForSeq(anchors, 2)).toBeUndefined();
  });
});

describe("splitThreadHistory", () => {
  it("includes the return at the fork point and keeps later and pending returns local", () => {
    const atFork = { seq: 2, summary: "继承回传" };
    const later = { seq: 3, summary: "本地回传" };
    const pending = { seq: null, summary: "待排定回传" };
    const history = splitThreadHistory({
      fork: { parentId: "a", forkSeq: 2, state: "open" },
      inherited: [{ seq: 1, message: { role: "assistant", content: "父会话回答" } }],
      returns: [atFork, later, pending],
    });

    expect(history.inherited.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(history.localReturns).toEqual([later, pending]);
  });
});

describe("buildThreadItems", () => {
  function turn(id: string, openingSeq: number | undefined, runFirstSeqs?: number[]) {
    return {
      id,
      conversationId: "c",
      openingSeq,
      runFirstSeqs,
      userMessage: `Q ${id}`,
      attachments: [],
      run: { status: "completed" },
      subAgentRuns: {},
      subAgentDescriptions: {},
    } as never;
  }

  it("places returns between retry attempts of the same turn", () => {
    const items = buildThreadItems(
      [turn("t1", 0, [0, 4])],
      [
        { seq: 2, summary: "between attempts" },
        { seq: 6, summary: "after turn" },
      ],
    );

    expect(items.map((item) => item.kind === "turn" ? `turn:${item.key}` : `return:${item.item.seq}`))
      .toEqual(["turn:t1", "return:2", "return:6"]);
  });

  it("keeps the order stable without retry positions", () => {
    const items = buildThreadItems(
      [turn("t1", 0), turn("t2", 5)],
      [{ seq: 3, summary: "between turns" }],
    );

    expect(items.map((item) => item.kind === "turn" ? `turn:${item.key}` : `return:${item.item.seq}`))
      .toEqual(["turn:t1", "return:3", "turn:t2"]);
  });

  it("keeps pending returns after the last turn", () => {
    const items = buildThreadItems(
      [turn("t1", 0, [0, 4])],
      [{ seq: null, summary: "pending" }],
    );

    expect(items.map((item) => item.kind)).toEqual(["turn", "return"]);
  });
});
