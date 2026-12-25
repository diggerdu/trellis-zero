import { ValidationError } from "../errors.js";

export interface FieldLimits {
  taskTitleCp: number;
  taskDescriptionCp: number;
  taskProgressSummaryCp: number;
  taskNextActionCp: number;
  taskHoldReasonCp: number;
  taskOwnerCp: number;
  taskVerificationSummaryCp: number;
  taskEvidenceMaxItems: number;
  taskEvidenceItemCp: number;
  taskDependsOnMaxItems: number;
  taskTagsMaxItems: number;
  taskTagCp: number;
  taskDocsMaxItems: number;
  taskDocPathCp: number;
  taskJsonMaxBytes: number;

  projectNameCp: number;
  projectSummaryCp: number;
  projectCurrentFocusCp: number;
  projectArchMaxItems: number;
  projectArchItemCp: number;
  projectKeyDocsMaxItems: number;
  projectKeyDocPathCp: number;
  projectKeyDocNoteCp: number;
  projectJsonMaxBytes: number;

  configJsonMaxBytes: number;
}

export const HARD_LIMITS: Readonly<FieldLimits> = Object.freeze({
  taskTitleCp: 80,
  taskDescriptionCp: 300,
  taskProgressSummaryCp: 200,
  taskNextActionCp: 150,
  taskHoldReasonCp: 150,
  taskOwnerCp: 48,
  taskVerificationSummaryCp: 200,
  taskEvidenceMaxItems: 8,
  taskEvidenceItemCp: 160,
  taskDependsOnMaxItems: 20,
  taskTagsMaxItems: 10,
  taskTagCp: 32,
  taskDocsMaxItems: 10,
  taskDocPathCp: 160,
  taskJsonMaxBytes: 4096,

  projectNameCp: 60,
  projectSummaryCp: 240,
  projectCurrentFocusCp: 200,
  projectArchMaxItems: 8,
  projectArchItemCp: 120,
  projectKeyDocsMaxItems: 8,
  projectKeyDocPathCp: 160,
  projectKeyDocNoteCp: 80,
  projectJsonMaxBytes: 2048,

  configJsonMaxBytes: 8192,
});

export const CONTEXT_LIMITS = Object.freeze({
  defaultMaxChars: 3600,
  hardMaxChars: 6000,
  defaultMaxTasksShown: 12,
  hardMaxTasksShown: 30,
  defaultRecallMaxChars: 3000,
  defaultReadMaxChars: 4000,
});

export function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) {
    count++;
  }
  return count;
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function hasSingleLineControlChars(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value);
}

export function hasMultiLineControlChars(value: string): boolean {
  // Allow \n and \t in short multiline descriptions, forbid other control bytes
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

export function mergeStricterLimits(overrides?: Partial<FieldLimits>): FieldLimits {
  if (!overrides) return { ...HARD_LIMITS };
  const merged: FieldLimits = { ...HARD_LIMITS };
  for (const key of Object.keys(overrides) as Array<keyof FieldLimits>) {
    const val = overrides[key];
    if (val === undefined) continue;
    const ceiling = HARD_LIMITS[key];
    if (!Number.isInteger(val) || val < 1 || val > ceiling) {
      throw new ValidationError(
        `Configured limit "${key}" must be an integer between 1 and system ceiling ${ceiling}.`,
        {
          field: `limits.${key}`,
          actual: val,
          limit: ceiling,
          hint: "Project config may tighten limits, never exceed system hard ceilings.",
        },
      );
    }
    merged[key] = val;
  }
  return merged;
}

export function assertCodePoints(
  field: string,
  value: string,
  maxCp: number,
  options: { singleLine?: boolean; minCp?: number; hint?: string } = {},
): void {
  const { singleLine = false, minCp = 0, hint } = options;
  if (singleLine && hasSingleLineControlChars(value)) {
    throw new ValidationError(
      `Field "${field}" must be a single line without control characters.`,
      { field, hint: hint ?? "Remove newlines or control characters." },
    );
  }
  if (!singleLine && hasMultiLineControlChars(value)) {
    throw new ValidationError(`Field "${field}" contains forbidden control characters.`, { field });
  }
  const actual = codePointLength(value);
  if (actual < minCp) {
    throw new ValidationError(`Field "${field}" cannot be empty (min ${minCp} code points).`, {
      field,
      actual,
      limit: minCp,
      unit: "codepoints",
    });
  }
  if (actual > maxCp) {
    throw new ValidationError(
      `Field "${field}" exceeds maximum length (${actual} > ${maxCp} code points).`,
      {
        field,
        actual,
        limit: maxCp,
        unit: "codepoints",
        hint: hint ?? "Keep JSON fields concise and move detailed prose into Markdown.",
      },
    );
  }
}

export function assertSerializedBytes(
  recordName: string,
  serializedJson: string,
  maxBytes: number,
  hint?: string,
): void {
  const actual = utf8ByteLength(serializedJson);
  if (actual > maxBytes) {
    throw new ValidationError(
      `${recordName} exceeds maximum serialized size (${actual} > ${maxBytes} UTF-8 bytes).`,
      {
        field: recordName,
        actual,
        limit: maxBytes,
        unit: "bytes",
        hint: hint ?? "Trim concise summary fields and move detailed notes into plan.md / findings.md.",
      },
    );
  }
}
