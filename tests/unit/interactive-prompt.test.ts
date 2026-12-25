import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  buildHostCheckboxChoices,
  PromptCancelledError,
  promptCheckbox,
  promptText,
} from "../../src/adapters/cli/prompt.js";

describe("Zero-dependency interactive CLI prompts", () => {
  it("supports arrow navigation, space toggle, toggle-all, and enter confirmation in promptCheckbox", async () => {
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const chunks: string[] = [];
    const output = new PassThrough();
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const choices = buildHostCheckboxChoices(new Set(["pi"]));
    const p = promptCheckbox("Select AI hosts:", choices, {
      input,
      output: output as unknown as NodeJS.WriteStream,
    });

    // Move down to Codex, toggle on with Space, move down to Claude, toggle on with Space, confirm with Enter
    input.write("\x1b[B"); // down -> codex
    input.write(" ");      // select codex
    input.write("\x1b[B"); // down -> claude
    input.write(" ");      // select claude
    input.write("\r");     // enter

    const selected = await p;
    expect(selected).toEqual(["pi", "codex", "claude"]);
    expect(chunks.join("")).toContain("Pi / Oh My Pi");
  });

  it("supports quick toggle-all ('a') and unselecting all for CLI-only mode", async () => {
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const output = new PassThrough();

    const choices = buildHostCheckboxChoices(new Set(["pi", "codex", "claude"]));
    const p = promptCheckbox("Select AI hosts:", choices, {
      input,
      output: output as unknown as NodeJS.WriteStream,
    });

    input.write("a"); // all selected -> clears all
    input.write("\r");

    expect(await p).toEqual([]);
  });

  it("rejects cleanly with PromptCancelledError on Ctrl+C", async () => {
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const output = new PassThrough();

    const choices = buildHostCheckboxChoices(new Set(["pi"]));
    const p = promptCheckbox("Select AI hosts:", choices, {
      input,
      output: output as unknown as NodeJS.WriteStream,
    });

    input.write("\x03"); // Ctrl+C
    await expect(p).rejects.toBeInstanceOf(PromptCancelledError);
  });

  it("returns default value when user presses Enter on promptText", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const p = promptText("Developer name", { defaultValue: "diggerdu", input, output });
    input.end("\n");
    expect(await p).toBe("diggerdu");
  });
});
