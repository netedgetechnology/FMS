import type { PlanOwnershipHintRow } from "../repositories/PlanOwnershipHintRepository";

// ---------------------------------------------------------------------
// Non-binding ownership hints for the Assign Ownership dialog.
//
// Hints only describe what the plan is connected to. They never select
// anything, never classify a plan, and a record WITHOUT a Business Entity
// is reported as exactly that - never as "Personal".
// ---------------------------------------------------------------------

const RECORD_LABELS: Record<PlanOwnershipHintRow["recordType"], string> = {
    ACCOUNT: "account",
    CATEGORY: "category",
    LOAN: "loan",
    INVESTMENT: "investment",
};

export interface PlanOwnershipHint {
    key: string;
    text: string;
    entityId: string | null;
}

/** De-duplicated, readable hint lines in a stable order. */
export function describePlanOwnershipHints(rows: readonly PlanOwnershipHintRow[]): PlanOwnershipHint[] {
    const hints: PlanOwnershipHint[] = [];
    const seen = new Set<string>();

    const ordered = [...rows].sort(
        (a, b) =>
            (a.via === b.via ? 0 : a.via === "LINKED_GOAL" ? -1 : 1) ||
            a.recordType.localeCompare(b.recordType) ||
            a.recordName.localeCompare(b.recordName)
    );

    for (const row of ordered) {
        const subject =
            row.via === "LINKED_GOAL"
                ? `Linked goal's ${RECORD_LABELS[row.recordType]} "${row.recordName}"`
                : `Component ${RECORD_LABELS[row.recordType]} "${row.recordName}"`;
        const through = row.throughName ? ` (repayment account "${row.throughName}")` : "";
        const owner = row.entityId
            ? `belongs to ${row.entityName ?? "an unknown business entity"}`
            : "has no Business Entity assigned";
        const text = `${subject}${through} ${owner}.`;
        if (seen.has(text)) continue;
        seen.add(text);
        hints.push({ key: text, text, entityId: row.entityId });
    }

    return hints;
}
