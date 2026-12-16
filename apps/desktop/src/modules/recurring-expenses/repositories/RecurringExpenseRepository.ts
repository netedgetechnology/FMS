import { Repository } from "@/core/database/engine/Repository";

import type {
    RecurrenceFrequency,
    RecurrenceIntervalUnit,
} from "../services/recurrence";
import type {
    RecurringExpense,
    RecurringExpenseFinanceType,
    RecurringExpenseStatus,
} from "../types";

// ---------------------------------------------------------------------
// Recurring Expenses - READ-ONLY access to recurring_expenses (migration
// 059). Every write goes through the atomic Rust command
// (recurringExpenseAtomic.ts) so it is saved whole or not at all.
// ---------------------------------------------------------------------

interface RecurringExpenseRow {
    id: string;
    name: string;
    description: string | null;
    category_id: string | null;
    subcategory_id: string | null;
    expected_amount: number;
    currency_id: string;
    finance_type: string;
    business_entity_id: string | null;
    payment_account_id: string | null;
    notes: string | null;
    frequency: string;
    interval_unit: string;
    interval_value: number;
    first_due_date: string;
    schedule_anchor_date: string;
    schedule_anchor_sequence: number;
    schedule_anchor_day: number | null;
    end_date: string | null;
    status: string;
    paused_at: string | null;
    reminder_enabled: number;
    reminder_days_before: number | null;
    created_at: string;
    updated_at: string;
}

const COLUMNS = `
    id, name, description, category_id, subcategory_id, expected_amount,
    currency_id, finance_type, business_entity_id, payment_account_id,
    notes, frequency, interval_unit, interval_value, first_due_date,
    schedule_anchor_date, schedule_anchor_sequence, schedule_anchor_day,
    end_date, status, paused_at, reminder_enabled, reminder_days_before,
    created_at, updated_at
`;

export function mapRecurringExpenseRow(row: RecurringExpenseRow): RecurringExpense {
    return {
        id: row.id,
        name: row.name,
        description: row.description,
        categoryId: row.category_id,
        subcategoryId: row.subcategory_id,
        expectedAmount: Number(row.expected_amount),
        currencyId: row.currency_id,
        financeType: row.finance_type as RecurringExpenseFinanceType,
        businessEntityId: row.business_entity_id,
        paymentAccountId: row.payment_account_id,
        notes: row.notes,
        frequency: row.frequency as RecurrenceFrequency,
        intervalUnit: row.interval_unit as RecurrenceIntervalUnit,
        intervalValue: Number(row.interval_value),
        firstDueDate: row.first_due_date,
        scheduleAnchorDate: row.schedule_anchor_date,
        scheduleAnchorSequence: Number(row.schedule_anchor_sequence),
        scheduleAnchorDay:
            row.schedule_anchor_day === null ? null : Number(row.schedule_anchor_day),
        endDate: row.end_date,
        status: row.status as RecurringExpenseStatus,
        pausedAt: row.paused_at,
        reminderEnabled: Number(row.reminder_enabled) === 1,
        reminderDaysBefore:
            row.reminder_days_before === null ? null : Number(row.reminder_days_before),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

export class RecurringExpenseRepository extends Repository {
    /** Whether migration 059's tables exist in this database. */
    async isAvailable(): Promise<boolean> {
        const rows = await this.select<{ n: number }>(
            `
            SELECT COUNT(*) AS n
            FROM sqlite_master
            WHERE type = 'table'
              AND name IN (
                  'recurring_expenses',
                  'recurring_expense_occurrences',
                  'recurring_expense_payment_links'
              )
            `
        );

        return Number(rows[0]?.n ?? 0) === 3;
    }

    /** Every live (not deleted) recurring expense, by name. */
    async getAll(): Promise<RecurringExpense[]> {
        const rows = await this.select<RecurringExpenseRow>(
            `
            SELECT ${COLUMNS}
            FROM recurring_expenses
            WHERE deleted_at IS NULL
            ORDER BY name COLLATE NOCASE, id
            `
        );

        return rows.map(mapRecurringExpenseRow);
    }

    /** Live expenses with status ACTIVE - the ones that generate cycles. */
    async getActive(): Promise<RecurringExpense[]> {
        const rows = await this.select<RecurringExpenseRow>(
            `
            SELECT ${COLUMNS}
            FROM recurring_expenses
            WHERE deleted_at IS NULL
              AND status = 'ACTIVE'
            ORDER BY id
            `
        );

        return rows.map(mapRecurringExpenseRow);
    }

    async getById(id: string): Promise<RecurringExpense | null> {
        const rows = await this.select<RecurringExpenseRow>(
            `
            SELECT ${COLUMNS}
            FROM recurring_expenses
            WHERE id = ?
              AND deleted_at IS NULL
            `,
            [id]
        );

        return rows[0] ? mapRecurringExpenseRow(rows[0]) : null;
    }
}
