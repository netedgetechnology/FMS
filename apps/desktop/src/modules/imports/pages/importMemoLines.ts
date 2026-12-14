import {
    isMemoLine,
    type NormalizedTransactionCandidate,
} from "@financeos/import-engine";

import type { PreviewOverrides } from "./ImportsPage";

// ---------------------------------------------------------------------
// Statement memo lines in the Import Preview.
//
// A memo line is a row the statement itself marks with a posting code
// that its own legend defines as neither a debit nor a credit - e.g. a
// credit card's monthly instalment ("M=Monthly Installments"), whose
// purchase was already debited when it was made (see statementCodes.ts
// in @financeos/import-engine). Importing it would count the same money
// twice, so:
//
// - It is SKIPPED BY DEFAULT. The default comes from the rows
//   themselves, never from stored state, so a fresh preview, a mapping
//   change or a restored draft all start with every memo line skipped.
// - Including one is an explicit, per-row user action
//   (overrides.includedMemoLines), confirmed after a double-counting
//   warning. An included memo line still has no direction: the user must
//   choose Income or Expense before it can be imported.
// - Skipping it again drops that choice, so it never lingers.
// - A direction learned from an earlier import of the same memo line
//   (see resolveMemoLineRule) is only pre-filled by that explicit
//   include action - never before, and never over a direction already
//   chosen. It stays editable.
// ---------------------------------------------------------------------

export type MemoLineState = "skipped" | "included";

const NO_MEMO_ROWS: ReadonlySet<number> = new Set();

export function memoLineRowNumbers(
    candidates: readonly NormalizedTransactionCandidate[]
): ReadonlySet<number> {
    let rows: Set<number> | null = null;

    for (const candidate of candidates) {
        if (isMemoLine(candidate)) {
            rows ??= new Set();
            rows.add(candidate.rowNumber);
        }
    }

    return rows ?? NO_MEMO_ROWS;
}

// Every row left out of the import: the user's own skips plus every
// memo line not explicitly included. Returns `skipped` itself when no
// memo line adds to it, so consumers keyed on it don't recompute.
export function effectiveSkippedRowNumbers(
    skipped: ReadonlySet<number>,
    memoRows: ReadonlySet<number>,
    includedMemoLines: ReadonlySet<number>
): ReadonlySet<number> {
    let effective: Set<number> | null = null;

    for (const rowNumber of memoRows) {
        if (
            !includedMemoLines.has(rowNumber) &&
            !skipped.has(rowNumber)
        ) {
            effective ??= new Set(skipped);
            effective.add(rowNumber);
        }
    }

    return effective ?? skipped;
}

export function memoLineState(
    rowNumber: number,
    memoRows: ReadonlySet<number>,
    effectiveSkipped: ReadonlySet<number>
): MemoLineState | undefined {
    if (!memoRows.has(rowNumber)) {
        return undefined;
    }

    return effectiveSkipped.has(rowNumber) ? "skipped" : "included";
}

// The explicit "Include anyway" action (after the warning was confirmed).
// `learnedDirection`: the Income/Expense learned for this memo line, if
// any - pre-filled only here, and only when no direction is set yet.
export function includeMemoLine(
    overrides: PreviewOverrides,
    rowNumber: number,
    learnedDirection?: "income" | "expense" | null
): PreviewOverrides {
    const included = new Set(overrides.includedMemoLines);
    included.add(rowNumber);

    const skipped = new Set(overrides.skipped);
    skipped.delete(rowNumber);

    const next = { ...overrides, includedMemoLines: included, skipped };

    if (!learnedDirection || overrides.direction.has(rowNumber)) {
        return next;
    }

    const direction = new Map(overrides.direction);
    direction.set(rowNumber, learnedDirection);

    return { ...next, direction };
}

// Back to the default: skipped, with any direction chosen for it
// dropped.
export function skipMemoLine(
    overrides: PreviewOverrides,
    rowNumber: number
): PreviewOverrides {
    const included = new Set(overrides.includedMemoLines);
    included.delete(rowNumber);

    const direction = new Map(overrides.direction);
    direction.delete(rowNumber);

    return { ...overrides, includedMemoLines: included, direction };
}

// The direction chosen for an included memo line ("" clears it).
export function setMemoLineDirection(
    overrides: PreviewOverrides,
    rowNumber: number,
    direction: "income" | "expense" | ""
): PreviewOverrides {
    const next = new Map(overrides.direction);

    if (direction) {
        next.set(rowNumber, direction);
    } else {
        next.delete(rowNumber);
    }

    return { ...overrides, direction: next };
}

// The preview's validation errors come from the rows as previewed, where
// a memo line has no type. Once the user has included it AND chosen
// Income or Expense, that one "type" error is resolved - every other
// error (and every other row) is kept exactly as it was.
export function withoutResolvedMemoLineErrors<
    ValidationError extends { rowNumber: number; field?: string },
>(
    validationErrors: readonly ValidationError[],
    candidates: readonly NormalizedTransactionCandidate[],
    memoRows: ReadonlySet<number>
): readonly ValidationError[] {
    if (memoRows.size === 0) {
        return validationErrors;
    }

    const resolved = new Set<number>();

    for (const candidate of candidates) {
        if (
            memoRows.has(candidate.rowNumber) &&
            candidate.type !== null
        ) {
            resolved.add(candidate.rowNumber);
        }
    }

    if (resolved.size === 0) {
        return validationErrors;
    }

    return validationErrors.filter(
        error =>
            !(error.field === "type" && resolved.has(error.rowNumber))
    );
}
