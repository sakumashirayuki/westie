import { spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";

export const DIFF_LIMITS = {
  totalBytes: 60_000,
  perFileBytes: 60_000,
  maxFiles: 50,
  maxBatches: 16,
};

// git diff 保留 3 行上下文，hunk 内的上下文行同样属于 GitHub 行内评论可落点的右侧行。
export const DIFF_CONTEXT_LINES = 3;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_HEADER = /^diff --git a\/(.+) b\/(.+)$/;

export function createExecGit(cwd = process.cwd()) {
  return function execGit(args) {
    const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
}

export function parseDiff(diffText, limits = DIFF_LIMITS) {
  const files = [];
  const gaps = [];
  let current = null;
  let currentHunk = null;

  const flush = () => {
    if (!current) return;
    if (current.binary) {
      gaps.push(`${current.path}: 二进制文件未审查`);
    } else {
      files.push(current);
    }
  };

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      const gitMatch = line.match(DIFF_GIT_HEADER);
      if (!gitMatch) {
        gaps.push(`无法解析文件路径，未送审 ${line}`);
        current = null;
        continue;
      }
      current = { path: gitMatch[2], hunks: [], diffLines: [], binary: false, truncated: false };
      currentHunk = null;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("Binary files ")) {
      current.binary = true;
      continue;
    }
    // 删除行保留在审查材料中，不占用新文件的行号。
    if (line) current.diffLines.push(line);
    const hunkMatch = line.match(HUNK_HEADER);
    if (hunkMatch) {
      currentHunk = {
        newStart: Number(hunkMatch[3]),
        newCount: Number(hunkMatch[4] ?? "1"),
        addedLines: [],
        contextLines: [],
        cursor: Number(hunkMatch[3]),
      };
      current.hunks.push(currentHunk);
      continue;
    }
    if (currentHunk && (line.startsWith("+") || line.startsWith(" "))) {
      if (line.startsWith("+")) {
        currentHunk.addedLines.push(currentHunk.cursor);
      } else {
        currentHunk.contextLines.push(currentHunk.cursor);
      }
      currentHunk.cursor += 1;
    }
  }
  flush();

  return groupFiles(files, gaps, limits);
}

function priority(path) {
  if (path.startsWith("docs/") || path.endsWith(".md")) return 2;
  if (/^(test|e2e)\/|\.(test|spec)\./.test(path)) return 1;
  return 0;
}

function groupFiles(files, gaps, limits) {
  const totalFiles = files.length + gaps.length;
  const batches = [];
  let batch;
  let batchBytes = 0;
  let totalBytes = 0;
  const fileLimit = Math.min(limits.perFileBytes, limits.totalBytes);

  // 优先送审实现，同类文件保留 Git 路径顺序。文件整体移入下一批，避免拆散 hunk。
  files.sort((a, b) => priority(a.path) - priority(b.path));
  for (const [index, file] of files.entries()) {
    const text = file.diffLines.join("\n");
    file.truncated = Buffer.byteLength(text) > fileLimit;
    file.diffText = file.truncated ? truncateLines(file.diffLines, fileLimit) : text;
    const bytes = Buffer.byteLength(file.diffText);
    if (!batch || batch.length >= limits.maxFiles || batchBytes + bytes > limits.totalBytes) {
      if (batches.length >= limits.maxBatches) {
        const skipped = files.slice(index);
        const paths = skipped.slice(0, limits.maxFiles).map((f) => f.path).join(", ");
        gaps.push(`超过 ${limits.maxBatches} 批，${skipped.length} 个文件未送审：${paths}${skipped.length > limits.maxFiles ? " 等" : ""}`);
        break;
      }
      batch = [];
      batchBytes = 0;
      batches.push(batch);
    }
    if (file.truncated) {
      gaps.push(`${file.path}: 单文件 diff 超过 ${fileLimit} 字节，已按行截断，该文件不发行内评论`);
    }
    batch.push(file);
    batchBytes += bytes;
    totalBytes += bytes;
  }

  return { files: batches.flat(), batches, coverageGaps: gaps, totalBytes, totalFiles };
}

function truncateLines(lines, maxBytes) {
  const keptLines = [];
  let usedBytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line) + (keptLines.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > maxBytes) break;
    keptLines.push(line);
    usedBytes += lineBytes;
  }
  // 单行本身超限时至少保留第一行，避免产出空 diff；truncated 标记仍由调用方设置。
  if (keptLines.length === 0 && lines.length > 0) {
    keptLines.push(lines[0]);
  }
  return keptLines.join("\n");
}

export function collectDiff({ event, execGit, limits = DIFF_LIMITS }) {
  const pullRequest = event?.pull_request;
  if (!pullRequest?.number || !pullRequest?.base?.sha || !pullRequest?.head?.sha) {
    throw new Error("事件缺少 pull_request.number/base.sha/head.sha，无法确定审查对象");
  }

  const baseSha = pullRequest.base.sha;
  const headSha = pullRequest.head.sha;
  const mergeBase = execGit(["merge-base", baseSha, headSha]).trim();
  const diffText = execGit(["diff", `--unified=${DIFF_CONTEXT_LINES}`, `${mergeBase}...${headSha}`]);

  if (!diffText.trim()) {
    throw new Error("merge-base 到 head 的 diff 为空，没有可审查内容");
  }

  return {
    prNumber: pullRequest.number,
    baseSha,
    headSha,
    mergeBase,
    ...parseDiff(diffText, limits),
  };
}

export function collectReviewInput({ event, execGit }) {
  const diffBundle = collectDiff({ event, execGit });
  // PR 对 REVIEW.md 的修改只作为待审内容，合入目标分支后才生效。
  const reviewRules = execGit(["show", `${diffBundle.baseSha}:REVIEW.md`]);
  return { diffBundle, reviewRules };
}
