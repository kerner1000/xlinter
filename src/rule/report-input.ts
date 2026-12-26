import type { FindingKind, Severity } from "./types.js";

export const SEVERITIES: readonly unknown[] = Object.keys({
  error: true,
  warn: true,
  note: true,
} satisfies Record<Severity, true>);

const KINDS: readonly unknown[] = Object.keys({
  absence: true,
  mismatch: true,
  forbidden: true,
  "parse-error": true,
  unobservable: true,
  other: true,
} satisfies Record<FindingKind, true>);

function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return value === null ? "null" : typeof value;
}

function assertFile(call: string, locator: unknown): void {
  const file = (locator as { file?: unknown } | null | undefined)?.file;
  if (typeof file !== "string") {
    throw new TypeError(`${call}: locator.file must be a string, got ${describe(file)}`);
  }
}

function assertMessage(call: string, message: unknown): void {
  if (message === undefined || message === null) throw new TypeError(`${call}: message is missing`);
}

function assertOneOf(call: string, field: string, value: unknown, known: readonly unknown[]): void {
  if (!known.includes(value)) {
    const list = known.map(describe).join(", ");
    throw new TypeError(`${call}: ${field} must be one of ${list}, got ${describe(value)}`);
  }
}

/**
 * Throw a TypeError for a finding the engine cannot place, count or print. The types already
 * require these fields, but a plugin rule can be plain JavaScript.
 */
export function assertReportInput(input: unknown): void {
  const { locator, message, severity, kind } = (input ?? {}) as Record<string, unknown>;
  assertFile("ctx.report", locator);
  assertMessage("ctx.report", message);
  // Without a severity the finding takes the instance's.
  if (severity !== undefined && severity !== null) {
    assertOneOf("ctx.report", "severity", severity, SEVERITIES);
  }
  assertOneOf("ctx.report", "kind", kind, KINDS);
}

/** Throw a TypeError for a note without a message, or with a locator that names no file. */
export function assertNoteInput(message: unknown, locator: unknown): void {
  assertMessage("ctx.note", message);
  if (locator) assertFile("ctx.note", locator);
}
