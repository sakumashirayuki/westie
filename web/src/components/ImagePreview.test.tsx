// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ImagePreview } from "./ImagePreview";

describe("ImagePreview", () => {
  it("opens the source image in an in-app dialog", () => {
    render(
      <ImagePreview src="blob:test" name="猫.png">
        <img src="blob:test" alt="猫.png" />
      </ImagePreview>,
    );

    fireEvent.click(screen.getByRole("button", { name: "查看 猫.png" }));

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("src"))
      .toBe("blob:test");
  });
});
