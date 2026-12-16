import { Repository } from "@/core/database/engine/Repository";

import type {
    OccurrenceResolution,
    RecurringExpenseOccurrence,
} from "../types";

// ---------------------------------------------------------------------
// Recurring Expenses - READ-ONLY access to recurring_expense_occurrences
// (migration 059). Writes go through the atomic Rust command.
// ---------------------------------------------------------------------

interface OccurrenceRow {
    id: string;
    recurring_expense_id: string;
    sequence: number;
    scheduled_due_date: string;
    due_date: string;
    expected_amount: number;
    currency_id: string;
    resolution: string | null;
    resolved_at: string | null;
    notes: string | null;
    created_at: string;
    updated_at: string;
}

const COLUMNS = `
    id, recurring_expense_id, sequence, scheduled_due_date, due_date,
    expected_amount, currency_id, resolution, resolved_at, notes,
    created_at, updated_at
`;

function mapRow(row: OccurrenceRow): RecurringExpenseOccurrence {
    return {
        id: row.id,
        recurringExpenseId: row.recurring_expense_id,
        sequence: Number(row.sequence),
        scheduledDueDate: row.scheduled_due_date,
        dueDate: row.due_date,
        expectedAmount: Number(row.expected_amount),
        currencyId: row.currency_id,
        resolution: row.resolution as OccurrenceResolution | null,
        resolvedAt: row.resolved_at,
        notes: row.notes,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

export interface LastRecordedOccurrence {
    sequence: number;
    /** The SCHEDULED date (never a manually moved one). */
    scheduledDueDate: string;
}

export class RecurringExpenseOccurrenceRepository extends Repository {
    /** Every occurrence of an expense (superseded ones included), by sequence. */
    async getByExpenseId(expenseId: string): Promise<RecurringExpenseOccurrence[]> {
        const rows = await this.select<OccurrenceRow>(
            `
            SELECT ${COLUMNS}
            FROM recurring_expense_occurrences
            WHERE recurring_expense_id = ?
            ORDER BY sequence
            `,
            [expenseId]
        );

        return rows.map(mapRow);
    }

    /**
     * Every occurrence of the given expenses (superseded ones included),
     * by expense then sequence - one query per 500 expenses.
     */
    async getByExpenseIds(expenseIds: readonly string[]): Promise<RecurringExpenseOccurrence[]> {
        const unique = [...new Set(expenseIds)];
        const result: RecurringExpenseOccurrence[] = [];

        for (let start = 0; start < unique.length; start += 500) {
            const ids = unique.slice(start, start + 500);
            const rows = await this.select<OccurrenceRow>(
                `
                SELECT ${COLUMNS}
                FROM recurring_expense_occurrences
                WHERE recurring_expense_id IN (${ids.map(() => "?").join(", ")})
                ORDER BY recurring_expense_id, sequence
                `,
                ids
            );

            result.push(...rows.map(mapRow));
        }

        return result;
    }

    async getById(id: string): Promise<RecurringExpenseOccurrence | null> {
        const rows = await this.select<OccurrenceRow>(
            `
            SELECT ${COLUMNS}
            FROM recurring_expense_occurrences
            WHERE id = ?
            `,
            [id]
        );

        return rows[0] ? mapRow(rows[0]) : null;
    }

    /** The highest-sequence occurrence of an expense, or null when none. */
    async getLastRecorded(expenseId: string): Promise<LastRecordedOccurrence | null> {
        const rows = await this.select<{ sequence: number; scheduled_due_date: string }>(
            `
            SELECT sequence, scheduled_due_date
            FROM recurring_expense_occurrences
            WHERE recurring_expense_id = ?
            ORDER BY sequence DESC
            LIMIT 1
            `,
            [expenseId]
        );

        return rows[0]
            ? {
                  sequence: Number(rows[0].sequence),
                  scheduledDueDate: rows[0].scheduled_due_date,
              }
            : null;
    }
}
