import assert from "node:assert/strict";
import test from "node:test";

import {
  AttachmentValidationError,
  decodeAttachmentBase64,
  sniffImageMediaType,
  validateAttachments,
} from "../src/attachments.js";

// 文档示例中的 1×1 PNG。
const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";

test("validates a minimal PNG and records dimensions and original bytes", async () => {
  const [validated] = await validateAttachments([{
    name: "pixel.png",
    mediaType: "image/png",
    data: PIXEL_PNG,
  }]);
  assert.equal(validated.mediaType, "image/png");
  assert.equal(validated.width, 1);
  assert.equal(validated.height, 1);
  assert.equal(validated.name, "pixel.png");
  assert.deepEqual(
    validated.data,
    Buffer.from(PIXEL_PNG, "base64"),
  );
});

test("rejects invalid Base64, non-image bytes, and media type mismatch", async () => {
  for (const [name, mediaType, data] of [
    ["bad.png", "image/png", "not-base64"],
    ["fake.png", "image/png", Buffer.from("plain text").toString("base64")],
    ["pixel.png", "image/jpeg", PIXEL_PNG],
  ] as const) {
    await assert.rejects(
      validateAttachments([{ name, mediaType, data }]),
      AttachmentValidationError,
    );
  }
});

test("reports each invalid attachment index and reason", async () => {
  await assert.rejects(
    validateAttachments([
      { name: "first.gif", mediaType: "image/gif", data: PIXEL_PNG },
      { name: "second.jpg", mediaType: "image/jpeg", data: PIXEL_PNG },
    ]),
    (error: unknown) => {
      assert.ok(error instanceof AttachmentValidationError);
      assert.deepEqual(error.issues.map(({ index }) => index), [0, 1]);
      assert.match(error.issues[0].reason, /Unsupported media type/);
      assert.match(error.issues[1].reason, /does not match/);
      return true;
    },
  );
});

test("decodes standard Base64 and rejects wrong padding or character set", () => {
  const bytes = decodeAttachmentBase64(PIXEL_PNG);
  assert.ok(bytes.byteLength > 0);
  assert.throws(() => decodeAttachmentBase64("not-base64"));
  assert.throws(() => decodeAttachmentBase64(""));
});

test("sniffs PNG and JPEG file signatures", () => {
  assert.equal(sniffImageMediaType(Buffer.from(PIXEL_PNG, "base64")), "image/png");
  assert.equal(
    sniffImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])),
    "image/jpeg",
  );
  assert.equal(sniffImageMediaType(Buffer.from("hello")), undefined);
});
