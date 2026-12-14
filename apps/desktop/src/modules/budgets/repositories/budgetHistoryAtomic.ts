import { invoke } from "@tauri-apps/api/core";

import type { BudgetChangeKind } from "../types";

// ---------------------------------------------------------------------
// Phase B1 - the ONLY write path for budget history: one call to the Rust
// command apply_budget_change_atomic (src-tauri/src/budget_history.rs),
// which writes the whole change in a single database transaction or
// nothing at all. JS-managed transactions are not used (the SQL plugin's
// pool would split them across connections).
//
// Field names are camelCase; the Rust side deserializes them as such.
// ---------------------------------------------------------------------

export interface BudgetRowFields {
    name: string;
    categoryId: string | null;
    businessEntityId: string | null;
    currencyId: string;
    periodType: string;
    startDate: string;
    endDate: string | null;
    isActive: boolean;
}

export interface NewBudgetVersion {
    id: string;
    effectiveFrom: string;
    amount: number;
    alertThreshold: number;
    includeChildCategories: boolean;
}

export interface ExpectedBudgetState {
    row: BudgetRowFields;
    amount: number;
    alertThreshold: number;
    includeChildCategories: boolean;
    lastSeq: number;
    liveVersionIds: string[];
}

export interface BudgetChangeRequest {
    budgetId: string;
    /** true only for a new budget (kind CREATE). */
    create?: boolean;
    expected?: ExpectedBudgetState;
    /** A budget with no history first gets its MIGRATED baseline. */
    baseline?: { changeId: string; versionId: string };
    change: {
        id: string;
        kind: Exclude<BudgetChangeKind, "MIGRATED">;
        effectiveFrom?: string | null;
        undoesChangeId?: string | null;
        relatedBudgetId?: string | null;
        reason?: string | null;
    };
    rowAfter: BudgetRowFields;
    supersedeVersionIds: string[];
    insertVersions: NewBudgetVersion[];
    successor?: {
        budgetId: string;
        row: BudgetRowFields;
        changeId: string;
        version: NewBudgetVersion;
    };
}

export const BUDGET_CHANGE_REFUSED = "BUDGET_CHANGE_REFUSED: ";

/**
 * Applies one planned change atomically. A refusal from the command is
 * rethrown with just its user-facing message.
 */
export async function applyBudgetChangeAtomic(
    request: BudgetChangeRequest
): Promise<void> {
    try {
        await invoke("apply_budget_change_atomic", { request });
    } catch (error) {
        const text =
            error instanceof Error ? error.message : String(error);
        const match = text.match(/BUDGET_CHANGE_REFUSED: (.*)$/s);

        throw new Error(
            match ? match[1] : text.replace(BUDGET_CHANGE_REFUSED, "")
        );
    }
}
