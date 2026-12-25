import readline from "node:readline";
import type { HostId } from "../hosts/shared.js";

export interface CheckboxChoice<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
  checked?: boolean;
}

export class PromptCancelledError extends Error {
  constructor() {
    super("Cancelled by user.");
    this.name = "PromptCancelledError";
  }
}

function useColor(output: NodeJS.WriteStream): boolean {
  return Boolean(output.isTTY) && !process.env.NO_COLOR;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  emerald: "\x1b[32m",
  cyan: "\x1b[36m",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
};

export function isInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function promptText(
  message: string,
  options: {
    defaultValue?: string;
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  } = {},
): Promise<string> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const rl = readline.createInterface({ input, output });
  const suffix = options.defaultValue ? ` (${options.defaultValue})` : "";

  return new Promise((resolve, reject) => {
    let settled = false;
    rl.on("SIGINT", () => {
      if (settled) return;
      settled = true;
      rl.close();
      output.write("\n");
      reject(new PromptCancelledError());
    });
    rl.question(`${message}${suffix}: `, (answer) => {
      if (settled) return;
      settled = true;
      rl.close();
      const trimmed = answer.trim();
      resolve(trimmed || options.defaultValue || "");
    });
  });
}

export async function promptCheckbox<T extends string>(
  message: string,
  choices: readonly CheckboxChoice<T>[],
  options: {
    input?: NodeJS.ReadStream;
    output?: NodeJS.WriteStream;
  } = {},
): Promise<T[]> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const colored = useColor(output);

  const selected = new Set<T>(choices.filter((c) => c.checked).map((c) => c.value));
  let cursor = 0;
  let renderedLines = 0;

  const paint = (code: string, text: string): string => (colored ? `${code}${text}${ANSI.reset}` : text);

  const render = (): void => {
    if (renderedLines > 0) {
      output.write(`\x1b[${renderedLines}A\r\x1b[J`);
    }
    const lines: string[] = [];
    lines.push(
      `${paint(ANSI.bold, message)} ${paint(ANSI.dim, "(↑/↓ move, Space toggle, a all, Enter confirm)")}`,
    );
    for (let i = 0; i < choices.length; i++) {
      const ch = choices[i]!;
      const active = i === cursor;
      const checked = selected.has(ch.value);
      const pointer = active ? paint(ANSI.cyan, "❯") : " ";
      const box = checked ? paint(ANSI.emerald, "[x]") : paint(ANSI.dim, "[ ]");
      const label = active ? paint(ANSI.bold, ch.label) : ch.label;
      const hint = ch.hint ? ` ${paint(ANSI.dim, ch.hint)}` : "";
      lines.push(`  ${pointer} ${box} ${label}${hint}`);
    }
    output.write(`${lines.join("\n")}\n`);
    renderedLines = lines.length;
  };

  return new Promise((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw);
    readline.emitKeypressEvents(input);
    if (input.isTTY && typeof input.setRawMode === "function") {
      input.setRawMode(true);
    }
    input.resume();
    if (colored) output.write(ANSI.hideCursor);
    render();

    const cleanup = (): void => {
      input.removeListener("keypress", onKeypress);
      if (input.isTTY && typeof input.setRawMode === "function") {
        input.setRawMode(wasRaw);
      }
      input.pause();
      if (colored) output.write(ANSI.showCursor);
    };

    const onKeypress = (str: string, key: readline.Key): void => {
      if ((key?.ctrl && key.name === "c") || key?.name === "escape") {
        cleanup();
        output.write("\n");
        reject(new PromptCancelledError());
        return;
      }

      if (key?.name === "return" || key?.name === "enter") {
        cleanup();
        const ordered = choices.filter((c) => selected.has(c.value)).map((c) => c.value);
        resolve(ordered);
        return;
      }

      if (key?.name === "up" || str === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        render();
        return;
      }

      if (key?.name === "down" || str === "j") {
        cursor = (cursor + 1) % choices.length;
        render();
        return;
      }

      if (key?.name === "space" || str === " ") {
        const val = choices[cursor]!.value;
        if (selected.has(val)) selected.delete(val);
        else selected.add(val);
        render();
        return;
      }

      if (str === "a" || str === "A") {
        if (selected.size === choices.length) {
          selected.clear();
        } else {
          for (const c of choices) selected.add(c.value);
        }
        render();
        return;
      }

      // Quick numeric toggle (1..9)
      if (/^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx >= 0 && idx < choices.length) {
          cursor = idx;
          const val = choices[idx]!.value;
          if (selected.has(val)) selected.delete(val);
          else selected.add(val);
          render();
        }
      }
    };

    input.on("keypress", onKeypress);
  });
}

export function buildHostCheckboxChoices(
  preselected: ReadonlySet<HostId>,
): CheckboxChoice<HostId>[] {
  return [
    {
      value: "pi",
      label: "Pi / Oh My Pi",
      hint: ".pi/extensions/trellis-zero/index.ts + prompts + .agents/skills",
      checked: preselected.has("pi"),
    },
    {
      value: "codex",
      label: "Codex CLI",
      hint: ".codex/hooks.json + config.toml + .agents/skills",
      checked: preselected.has("codex"),
    },
    {
      value: "claude",
      label: "Claude Code",
      hint: ".claude/settings.json + commands + skills",
      checked: preselected.has("claude"),
    },
  ];
}
