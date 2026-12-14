import { Repository } from "@/core/database/engine/Repository";

import type {
    BudgetChange,
    BudgetChangeKind,
    BudgetHistory,
    BudgetHistoryState,
    BudgetRowSnapshot,
    BudgetVersion,
} from "../types";

import { normalizeRowSnapshot } from "../services/budgetVersions";

// ---------------------------------------------------------------------
// Phase B1 - READ-ONLY access to budget_changes / budget_versions.
//
// Every write goes through the atomic Rust command
// (budgetHistoryAtomic.ts) - never through this repository. Until
// migration 057 has been applied the tables do not exist: isAvailable()
// is false, every read returns nothing, and the app keeps the pre-B1
// behaviour.
// ---------------------------------------------------------------------

interface VersionRow {
    id: string;
    budgetId: string;
    effectiveFrom: string;
    amount: number;
    alertThreshold: number;
    includeChildCategories: number | boolean;
    createdByChangeId: string;
    supersededByChangeId: string | null;
    supersededAt: string | null;
}

interface ChangeRow {
    id: string;
    budgetId: string;
    seq: number;
    kind: string;
    effectiveFrom: string | null;
    undoesChangeId: string | null;
    relatedBudgetId: string | null;
    beforeJson: string | null;
    afterJson: string | null;
    reason: string | null;
    createdAt: string;
}

const VERSION_COLUMNS = `
    id,
    budget_id AS budgetId,
    effective_from AS effectiveFrom,
    amount,
    alert_threshold AS alertThreshold,
    include_child_categories AS includeChildCategories,
    created_by_change_id AS createdByChangeId,
    superseded_by_change_id AS supersededByChangeId,
    superseded_at AS supersededAt
`;

function toVersion(row: VersionRow): BudgetVersion {
    return {
        ...row,
        amount: Number(row.amount),
        alertThreshold: Number(row.alertThreshold),
        includeChildCategories: Boolean(row.includeChildCategories),
        supersededByChangeId: row.supersededByChangeId ?? null,
        supersededAt: row.supersededAt ?? null,
    };
}

export function parseRowSnapshot(
    json: string | null | undefined
): BudgetRowSnapshot | null {
    if (!json) {
        return null;
    }

    try {
        return normalizeRowSnapshot(JSON.parse(json));
    } catch {
        return null;
    }
}

function toChange(row: ChangeRow): BudgetChange {
    return {
        id: row.id,
        budgetId: row.budgetId,
        seq: Number(row.seq),
        kind: row.kind as BudgetChangeKind,
        effectiveFrom: row.effectiveFrom ?? null,
        undoesChangeId: row.undoesChangeId ?? null,
        relatedBudgetId: row.relatedBudgetId ?? null,
        before: parseRowSnapshot(row.beforeJson),
        after: parseRowSnapshot(row.afterJson),
        reason: row.reason ?? null,
        createdAt: row.createdAt,
    };
}

export class BudgetHistoryRepository extends Repository {
    /** Both history tables exist (migration 057 applied). */
    async isAvailable(): Promise<boolean> {
        const rows = await this.select<{ name: string }>(
            `
            SELECT name
            FROM sqlite_master
            WHERE type = 'table'
              AND name IN ('budget_changes', 'budget_versions')
            `
        );

        return rows.length === 2;
    }

    /**
     * Every budget's history state - live versions, last seq and latest
     * snapshot - keyed by budget id. Budgets without history rows are
     * absent. Empty when the tables do not exist.
     */
    async getStates(): Promise<Map<string, BudgetHistoryState>> {
        const states = new Map<string, BudgetHistoryState>();

        if (!(await this.isAvailable())) {
            return states;
        }

        const [versions, latest] = await Promise.all([
            this.select<VersionRow>(
                `
                SELECT ${VERSION_COLUMNS}
                FROM budget_versions
                WHERE superseded_at IS NULL
                ORDER BY budget_id, effective_from
                `
            ),
            this.select<{
                budgetId: string;
                seq: number;
                afterJson: string | null;
            }>(
                `
                SELECT
                    c.budget_id AS budgetId,
                    c.seq,
                    c.after_json AS afterJson
                FROM budget_changes c
                WHERE c.seq = (
                    SELECT MAX(m.seq)
                    FROM budget_changes m
                    WHERE m.budget_id = c.budget_id
                )
                `
            ),
        ]);

        const stateOf = (budgetId: string): BudgetHistoryState => {
            let state = states.get(budgetId);

            if (!state) {
                state = { versions: [], lastSeq: 0, latestSnapshot: null };
                states.set(budgetId, state);
            }

            return state;
        };

        for (const row of versions) {
            stateOf(row.budgetId).versions.push(toVersion(row));
        }

        for (const row of latest) {
            const state = stateOf(row.budgetId);
            state.lastSeq = Number(row.seq);
            state.latestSnapshot = parseRowSnapshot(row.afterJson);
        }

        return states;
    }

    /** One budget's full history (every change, every version). */
    async getHistory(budgetId: string): Promise<BudgetHistory> {
        if (!(await this.isAvailable())) {
            return { changes: [], versions: [] };
        }

        const [changes, versions] = await Promise.all([
            this.select<ChangeRow>(
                `
                SELECT
                    id,
                    budget_id AS budgetId,
                    seq,
                    kind,
                    effective_from AS effectiveFrom,
                    undoes_change_id AS undoesChangeId,
                    related_budget_id AS relatedBudgetId,
                    before_json AS beforeJson,
                    after_json AS afterJson,
                    reason,
                    created_at AS createdAt
                FROM budget_changes
                WHERE budget_id = ?
                ORDER BY seq
                `,
                [budgetId]
            ),
            this.select<VersionRow>(
                `
                SELECT ${VERSION_COLUMNS}
                FROM budget_versions
                WHERE budget_id = ?
                ORDER BY effective_from, created_by_change_id
                `,
                [budgetId]
            ),
        ]);

        return {
            changes: changes.map(toChange),
            versions: versions.map(toVersion),
        };
    }
}
