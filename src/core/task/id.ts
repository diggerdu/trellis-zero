import crypto from "node:crypto";
import { ConflictError } from "../errors.js";
import { TASK_SLUG_REGEX } from "../schema/task.js";

export function slugifyTitle(title: string, fallback = "task"): string {
  const ascii = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");

  if (ascii && TASK_SLUG_REGEX.test(ascii)) {
    return ascii;
  }

  // Deterministic ASCII fallback when title is purely CJK/non-Latin
  const hash = crypto.createHash("sha256").update(title).digest("hex").slice(0, 8);
  const candidate = `${fallback}-${hash}`.slice(0, 48);
  return TASK_SLUG_REGEX.test(candidate) ? candidate : `task-${hash}`;
}

export function generateTaskId(existingIds: ReadonlySet<string>, maxAttempts = 64): string {
  for (let i = 0; i < maxAttempts; i++) {
    const id = `t-${crypto.randomBytes(3).toString("hex")}`;
    if (!existingIds.has(id)) {
      return id;
    }
  }
  throw new ConflictError("ID_COLLISION", "Failed to allocate a unique short-hash task ID after retries.");
}

export function taskDirName(id: string, slug: string): string {
  return `${id}-${slug}`;
}
