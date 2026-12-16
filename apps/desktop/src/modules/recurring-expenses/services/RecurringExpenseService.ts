import { requestNotificationCheck } from "@/modules/notifications/services/notificationCheckScheduler";

import {
    applyRecurringExpenseChange,
    type CurrencyChangeChoice,
    type ExpenseFields,
    type NewOccurrenceRow,
    type RecurringExpenseChangeOutcome,
    type RecurringExpenseOperation,
    type ScheduleFields,
} from "../repositories/recurringExpenseAtomic";
import { RecurringExpenseOccurrenceRepository } from "../repositories/RecurringExpenseOccurrenceRepository";
import { RecurringExpensePaymentLinkRepository } from "../repositories/RecurringExpensePaymentLinkRepository";
import { RecurringExpenseRepository } from "../repositories/RecurringExpenseRepository";
import type {
    LinkedTransactionFacts,
    PaymentLinkCandidate,
    RecurringExpense,
    RecurringExpenseFinanceType,
    RecurringExpenseOccurrence,
    RecurringExpensePaymentLink,
} from "../types";

import { CANDIDATE_LIMIT } from "./paymentLinking";

import { scheduleOf } from "./scheduleOf";
import {
    computeOccurrencePayment,
    type OccurrencePayment,
} from "./occurrencePayment";
import {
    isIsoDate,
    localIsoDate,
    occurrencesToGenerate,
    reanchorSchedule,
    recurrenceRuleError,
    recurrenceScheduleError,
    reminderLeadDaysError,
    resolveRecurrenceInterval,
    resumeSchedule,
    type RecurrenceFrequency,
    type RecurrenceSchedule,
} from "./recurrence";

// ---------------------------------------------------------------------
// Recurring Expenses - Phase 2 service.
//
// Plans every change with the Phase 1 recurrence module and applies it
// through ONE atomic Rust command call (recurringExpenseAtomic.ts), which
// re-checks the structural rules inside its own database transaction.
// Reads payment state live (occurrencePayment.ts) - nothing about what
// was paid is ever stored.
// ---------------------------------------------------------------------

export interface RecurringExpenseInput {
    name: string;
    description?: string | null;
    categoryId?: string | null;
    subcategoryId?: string | null;
    expectedAmount: number;
    currencyId: string;
    financeType: RecurringExpenseFinanceType;
    businessEntityId?: string | null;
    paymentAccountId?: string | null;
    notes?: string | null;
    frequency: RecurrenceFrequency;
    intervalValue?: number | null;
    intervalUnit?: string | null;
    firstDueDate: string;
    endDate?: string | null;
    reminderEnabled: boolean;
    reminderDaysBefore?: number | null;
}

export type RecurringExpenseFieldsInput = Pick<
    RecurringExpenseInput,
    | "name"
    | "description"
    | "categoryId"
    | "subcategoryId"
    | "expectedAmount"
    | "currencyId"
    | "financeType"
    | "businessEntityId"
    | "paymentAccountId"
    | "notes"
    | "reminderEnabled"
    | "reminderDaysBefore"
>;

export interface ScheduleChangeInput {
    /**
     * The first cycle to reschedule; default: the first open one due today
     * or later (overdue cycles are kept).
     */
    fromSequence?: number;
    /** Its new due date. */
    dueDate: string;
    frequency: RecurrenceFrequency;
    intervalValue?: number | null;
    intervalUnit?: string | null;
    /** Undefined keeps the current end date. */
    endDate?: string | null;
    /** A new expected amount for the rescheduled cycles and the definition. */
    expectedAmount?: number | null;
}

export interface OccurrenceWithPayment {
    occurrence: RecurringExpenseOccurrence;
    payment: OccurrencePayment;
    /** Every link, live and unlinked (history), oldest first. */
    links: RecurringExpensePaymentLink[];
}

/** One cycle's payments, with the current facts of every transaction it was ever linked to. */
export interface OccurrencePaymentDetail extends OccurrenceWithPayment {
    /** Keyed by transaction id - live and unlinked links alike; a missing id = row gone. */
    transactions: ReadonlyMap<string, LinkedTransactionFacts>;
}

export { scheduleOf };

/** Generation passes per expense at most (each up to 500 cycles). */
const MAX_GENERATION_PASSES = 50;

const trimOrNull = (value: string | null | undefined) => {
    const trimmed = value?.trim() ?? "";

    return trimmed === "" ? null : trimmed;
};

/** Why the definition fields are invalid, or null. */
export function expenseFieldsError(fields: RecurringExpenseFieldsInput): string | null {
    if (!fields.name?.trim()) {
        return "Enter a name.";
    }

    if (!Number.isFinite(fields.expectedAmount) || fields.expectedAmount <= 0) {
        return "The expected amount must be greater than zero.";
    }

    if (!fields.currencyId?.trim()) {
        return "Choose a currency.";
    }

    if (fields.financeType === "BUSINESS") {
        if (!trimOrNull(fields.businessEntityId)) {
            return "A Business expense needs a Business Entity.";
        }
    } else if (fields.financeType === "PERSONAL") {
        if (trimOrNull(fields.businessEntityId)) {
            return "A Personal expense can't have a Business Entity.";
        }
    } else {
        return "Choose Personal or Business.";
    }

    if (fields.reminderEnabled) {
        if (fields.reminderDaysBefore === null || fields.reminderDaysBefore === undefined) {
            return "Choose when to be reminded.";
        }

        return reminderLeadDaysError(fields.reminderDaysBefore);
    }

    if (fields.reminderDaysBefore !== null && fields.reminderDaysBefore !== undefined) {
        return reminderLeadDaysError(fields.reminderDaysBefore);
    }

    return null;
}

/** Why a new expense is invalid, or null. */
export function recurringExpenseInputError(input: RecurringExpenseInput): string | null {
    const fieldsError = expenseFieldsError(input);

    if (fieldsError) {
        return fieldsError;
    }

    const ruleError = recurrenceRuleError(input);

    if (ruleError) {
        return ruleError;
    }

    if (!isIsoDate(input.firstDueDate)) {
        return "Enter a valid first due date.";
    }

    const endDate = trimOrNull(input.endDate);

    if (endDate !== null) {
        if (!isIsoDate(endDate)) {
            return "Enter a valid end date.";
        }

        if (endDate < input.firstDueDate) {
            return "The end date can't be before the first due date.";
        }
    }

    return null;
}

export function toExpenseFields(fields: RecurringExpenseFieldsInput): ExpenseFields {
    const isBusiness = fields.financeType === "BUSINESS";

    return {
        name: fields.name.trim(),
        description: trimOrNull(fields.description),
        categoryId: trimOrNull(fields.categoryId),
        subcategoryId: trimOrNull(fields.subcategoryId),
        expectedAmount: Number(fields.expectedAmount),
        currencyId: fields.currencyId.trim(),
        financeType: fields.financeType,
        businessEntityId: isBusiness ? trimOrNull(fields.businessEntityId) : null,
        paymentAccountId: trimOrNull(fields.paymentAccountId),
        notes: trimOrNull(fields.notes),
        reminderEnabled: Boolean(fields.reminderEnabled),
        reminderDaysBefore: fields.reminderDaysBefore ?? null,
    };
}

export function toScheduleFields(
    frequency: RecurrenceFrequency,
    schedule: RecurrenceSchedule
): ScheduleFields {
    return {
        frequency,
        intervalUnit: schedule.interval.unit,
        intervalValue: schedule.interval.value,
        scheduleAnchorDate: schedule.anchorDate,
        scheduleAnchorSequence: schedule.anchorSequence,
        scheduleAnchorDay: schedule.anchorDayOfMonth ?? null,
        endDate: schedule.endDate,
    };
}

/** The reminder lead time used as the generation horizon. */
export function generationLeadDays(
    expense: Pick<RecurringExpense, "reminderEnabled" | "reminderDaysBefore">
): number {
    return expense.reminderEnabled ? expense.reminderDaysBefore ?? 0 : 0;
}

/**
 * The cycles to create for a schedule on `today` (Phase 1 rules), as rows.
 */
export function planOccurrenceRows(params: {
    schedule: RecurrenceSchedule;
    today: string;
    fromSequence: number;
    lastRecordedScheduledDate: string | null;
    leadDays: number;
    expectedAmount: number;
    currencyId: string;
    newId: () => string;
}): { rows: NewOccurrenceRow[]; truncated: boolean } {
    const planned = occurrencesToGenerate(params.schedule, {
        today: params.today,
        fromSequence: params.fromSequence,
        lastRecordedScheduledDate: params.lastRecordedScheduledDate,
        leadDays: params.leadDays,
    });

    return {
        rows: planned.occurrences.map(occurrence => ({
            id: params.newId(),
            sequence: occurrence.sequence,
            scheduledDueDate: occurrence.dueDate,
            expectedAmount: params.expectedAmount,
            currencyId: params.currencyId,
        })),
        truncated: planned.truncated,
    };
}

export interface RecurringGenerationFailure {
    expenseId: string;
    expenseName: string;
    message: string;
}

/** Some expenses could not generate their cycles; every other one did. */
export class RecurringGenerationError extends Error {
    constructor(
        readonly failures: readonly RecurringGenerationFailure[],
        readonly insertedOccurrences: number,
        readonly expenses: number
    ) {
        super(
            `Cycles could not be created for ${failures.length} of ${expenses} recurring expense${expenses === 1 ? "" : "s"}: ` +
                failures.map(failure => `${failure.expenseName} (${failure.message})`).join("; ")
        );
        this.name = "RecurringGenerationError";
    }
}

export interface RecurringExpenseServiceDeps {
    expenses?: RecurringExpenseRepository;
    occurrences?: RecurringExpenseOccurrenceRepository;
    links?: RecurringExpensePaymentLinkRepository;
    apply?: (operation: RecurringExpenseOperation) => Promise<RecurringExpenseChangeOutcome>;
    newId?: () => string;
    today?: () => string;
    /**
     * Called after every successful user change (all operations except
     * automatic cycle generation) - by default it asks for a notification
     * check, so reminders follow the change at once.
     */
    onChanged?: (kind: RecurringExpenseOperation["kind"]) => void;
}

export class RecurringExpenseService {
    private readonly expenses: RecurringExpenseRepository;
    private readonly occurrences: RecurringExpenseOccurrenceRepository;
    private readonly links: RecurringExpensePaymentLinkRepository;
    private readonly apply: (operation: RecurringExpenseOperation) => Promise<RecurringExpenseChangeOutcome>;
    private readonly newId: () => string;
    private readonly today: () => string;

    constructor(deps: RecurringExpenseServiceDeps = {}) {
        this.expenses = deps.expenses ?? new RecurringExpenseRepository();
        this.occurrences = deps.occurrences ?? new RecurringExpenseOccurrenceRepository();
        this.links = deps.links ?? new RecurringExpensePaymentLinkRepository();
        const apply = deps.apply ?? applyRecurringExpenseChange;
        const onChanged = deps.onChanged ?? (() => requestNotificationCheck("recurring-change"));

        this.apply = async operation => {
            const outcome = await apply(operation);

            if (operation.kind !== "GENERATE_OCCURRENCES") {
                onChanged(operation.kind);
            }

            return outcome;
        };
        this.newId = deps.newId ?? (() => crypto.randomUUID());
        this.today = deps.today ?? (() => localIsoDate(new Date()));
    }

    async isAvailable(): Promise<boolean> {
        return await this.expenses.isAvailable();
    }

    async getAll(): Promise<RecurringExpense[]> {
        return await this.expenses.getAll();
    }

    async getById(id: string): Promise<RecurringExpense | null> {
        return await this.expenses.getById(id);
    }

    private async requireExpense(id: string): Promise<RecurringExpense> {
        const expense = await this.expenses.getById(id);

        if (!expense) {
            throw new Error("This recurring expense no longer exists.");
        }

        return expense;
    }

    /** Creates an expense with the cycles it needs today. Returns its id. */
    async create(input: RecurringExpenseInput): Promise<string> {
        const error = recurringExpenseInputError(input);

        if (error) {
            throw new Error(error);
        }

        const expenseId = this.newId();
        const fields = toExpenseFields(input);
        const schedule: RecurrenceSchedule = {
            anchorDate: input.firstDueDate,
            anchorSequence: 1,
            interval: resolveRecurrenceInterval(input),
            anchorDayOfMonth: null,
            endDate: trimOrNull(input.endDate),
        };

        const planned = planOccurrenceRows({
            schedule,
            today: this.today(),
            fromSequence: 1,
            lastRecordedScheduledDate: null,
            leadDays: generationLeadDays(fields),
            expectedAmount: fields.expectedAmount,
            currencyId: fields.currencyId,
            newId: this.newId,
        });

        await this.apply({
            kind: "CREATE_EXPENSE",
            expenseId,
            fields,
            firstDueDate: input.firstDueDate,
            schedule: toScheduleFields(input.frequency, schedule),
            occurrences: planned.rows,
        });

        if (planned.truncated) {
            await this.generateForExpense(expenseId);
        }

        return expenseId;
    }

    /**
     * Saves the definition. A new amount applies to future cycles, and to
     * the upcoming open cycles (unpaid, no live links) from
     * `applyToOpenFromSequence` when given - never to anything else. A new
     * currency moves the unpaid, unlinked cycles chosen by `currencyChange`
     * (required by the command whenever any exist); cycles with a linked
     * payment keep their currency.
     */
    async update(
        id: string,
        input: RecurringExpenseFieldsInput,
        options: { applyToOpenFromSequence?: number | null; currencyChange?: CurrencyChangeChoice | null } = {}
    ): Promise<void> {
        const error = expenseFieldsError(input);

        if (error) {
            throw new Error(error);
        }

        await this.requireExpense(id);

        await this.apply({
            kind: "UPDATE_EXPENSE",
            expenseId: id,
            fields: toExpenseFields(input),
            applyToOpenFromSequence: options.applyToOpenFromSequence ?? null,
            currencyChange: options.currencyChange ?? null,
        });
    }

    /**
     * Creates the cycles an ACTIVE expense needs today (date-driven). Safe
     * to call any number of times: a plan made from an out-of-date view
     * is refused as stale by the command and nothing is written.
     */
    async generateForExpense(expenseId: string): Promise<number> {
        let inserted = 0;

        for (let pass = 0; pass < MAX_GENERATION_PASSES; pass += 1) {
            const expense = await this.expenses.getById(expenseId);

            if (!expense || expense.status !== "ACTIVE") {
                return inserted;
            }

            const last = await this.occurrences.getLastRecorded(expenseId);
            const schedule = scheduleOf(expense);
            const fromSequence = Math.max(
                (last?.sequence ?? 0) + 1,
                schedule.anchorSequence
            );

            const planned = planOccurrenceRows({
                schedule,
                today: this.today(),
                fromSequence,
                // A row before the schedule's anchor belongs to an earlier
                // schedule: it never bounds this one.
                lastRecordedScheduledDate:
                    last && last.sequence >= schedule.anchorSequence
                        ? last.scheduledDueDate
                        : null,
                leadDays: generationLeadDays(expense),
                expectedAmount: expense.expectedAmount,
                currencyId: expense.currencyId,
                newId: this.newId,
            });

            if (planned.rows.length === 0) {
                return inserted;
            }

            const outcome = await this.apply({
                kind: "GENERATE_OCCURRENCES",
                expenseId,
                expectedLastSequence: last?.sequence ?? null,
                occurrences: planned.rows,
            });

            if (outcome.stale) {
                // Another pass got there first - re-read and try again.
                continue;
            }

            inserted += outcome.insertedOccurrences;

            if (!planned.truncated) {
                return inserted;
            }
        }

        return inserted;
    }

    /**
     * Generation for every ACTIVE expense. Each expense is generated on its
     * own: one that fails (a refusal, a database error) does not stop the
     * others. Every failure is still reported - after all expenses have had
     * their turn, a RecurringGenerationError lists them - and is retried on
     * the next call (generation is idempotent).
     */
    async generateAll(): Promise<{ insertedOccurrences: number; expenses: number }> {
        const active = await this.expenses.getActive();
        let insertedOccurrences = 0;
        const failures: RecurringGenerationFailure[] = [];

        for (const expense of active) {
            try {
                insertedOccurrences += await this.generateForExpense(expense.id);
            } catch (error) {
                failures.push({
                    expenseId: expense.id,
                    expenseName: expense.name,
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }

        if (failures.length > 0) {
            throw new RecurringGenerationError(failures, insertedOccurrences, active.length);
        }

        return { insertedOccurrences, expenses: active.length };
    }

    /** Links an existing Expense transaction. Never changes the transaction. */
    async linkTransaction(occurrenceId: string, transactionId: string): Promise<string> {
        const linkId = this.newId();

        await this.apply({
            kind: "LINK_TRANSACTION",
            linkId,
            occurrenceId,
            transactionId,
        });

        return linkId;
    }

    /** Unlinks (the link row is kept as history; the transaction is untouched). */
    async unlinkTransaction(linkId: string): Promise<void> {
        await this.apply({ kind: "UNLINK_TRANSACTION", linkId });
    }

    async skipOccurrence(occurrenceId: string): Promise<void> {
        await this.apply({ kind: "SKIP_OCCURRENCE", occurrenceId });
    }

    async unskipOccurrence(occurrenceId: string): Promise<void> {
        await this.apply({ kind: "UNSKIP_OCCURRENCE", occurrenceId });
    }

    /**
     * This cycle only: move its due date and/or change its expected amount
     * or notes. Its scheduled date and every other cycle stay as they are.
     */
    async updateOccurrence(
        occurrenceId: string,
        change: { dueDate?: string | null; expectedAmount?: number | null; notes?: string | null }
    ): Promise<void> {
        if (change.dueDate !== undefined && change.dueDate !== null && !isIsoDate(change.dueDate)) {
            throw new Error("Enter a valid due date.");
        }

        if (
            change.expectedAmount !== undefined &&
            change.expectedAmount !== null &&
            !(Number.isFinite(change.expectedAmount) && change.expectedAmount > 0)
        ) {
            throw new Error("The expected amount must be greater than zero.");
        }

        await this.apply({
            kind: "UPDATE_OCCURRENCE",
            occurrenceId,
            dueDate: change.dueDate ?? null,
            expectedAmount: change.expectedAmount ?? null,
            updateNotes: change.notes !== undefined,
            notes: trimOrNull(change.notes),
        });
    }

    /**
     * This and later cycles: a new due date, recurrence, end date or amount.
     * Open cycles from `fromSequence` are superseded (kept as history,
     * hidden) and replaced under the new schedule; paid, linked or skipped
     * cycles - and everything before `fromSequence` - are never touched.
     */
    async changeSchedule(expenseId: string, change: ScheduleChangeInput): Promise<void> {
        const expense = await this.requireExpense(expenseId);
        const ruleError = recurrenceRuleError(change);

        if (ruleError) {
            throw new Error(ruleError);
        }

        if (!isIsoDate(change.dueDate)) {
            throw new Error("Enter a valid due date.");
        }

        if (
            change.expectedAmount !== undefined &&
            change.expectedAmount !== null &&
            !(Number.isFinite(change.expectedAmount) && change.expectedAmount > 0)
        ) {
            throw new Error("The expected amount must be greater than zero.");
        }

        const occurrences = await this.occurrences.getByExpenseId(expenseId);
        const linkRows = await this.links.getByOccurrenceIds(occurrences.map(o => o.id));
        const liveLinked = new Set(
            linkRows.filter(link => link.unlinkedAt === null).map(link => link.occurrenceId)
        );

        const lastSequence = occurrences.length
            ? occurrences[occurrences.length - 1].sequence
            : 0;

        // Default: the first open cycle due today or later. Overdue unpaid
        // cycles are real obligations and stay as they are (decision
        // Option A) - rescheduling one of them needs an explicit
        // `fromSequence`.
        const today = this.today();
        const fromSequence =
            change.fromSequence ??
            occurrences.find(
                o => o.resolution === null && !liveLinked.has(o.id) && o.dueDate >= today
            )?.sequence ??
            lastSequence + 1;

        const interval = resolveRecurrenceInterval(change);
        const schedule = reanchorSchedule(scheduleOf(expense), {
            fromSequence: lastSequence + 1,
            dueDate: change.dueDate,
            interval,
            endDate: change.endDate === undefined ? expense.endDate : trimOrNull(change.endDate),
        });

        const scheduleError = recurrenceScheduleError(schedule);

        if (scheduleError) {
            throw new Error(scheduleError);
        }

        const amount = change.expectedAmount ?? expense.expectedAmount;
        const planned = planOccurrenceRows({
            schedule,
            today,
            fromSequence: schedule.anchorSequence,
            lastRecordedScheduledDate: null,
            leadDays: generationLeadDays(expense),
            expectedAmount: amount,
            currencyId: expense.currencyId,
            newId: this.newId,
        });

        await this.apply({
            kind: "CHANGE_SCHEDULE",
            expenseId,
            fromSequence,
            schedule: toScheduleFields(change.frequency, schedule),
            expectedAmount: change.expectedAmount ?? null,
            occurrences: planned.rows,
        });

        if (planned.truncated) {
            await this.generateForExpense(expenseId);
        }
    }

    async pause(expenseId: string): Promise<void> {
        await this.requireExpense(expenseId);
        await this.apply({ kind: "PAUSE", expenseId, pausedAt: this.today() });
    }

    /**
     * Resumes on the original cadence (the first scheduled date on or after
     * today), or on `dueDate` when given. Cycles that fell inside the pause
     * are never created.
     */
    async resume(expenseId: string, options: { dueDate?: string } = {}): Promise<void> {
        const expense = await this.requireExpense(expenseId);
        const last = await this.occurrences.getLastRecorded(expenseId);
        const current = scheduleOf(expense);
        const fromSequence = Math.max((last?.sequence ?? 0) + 1, current.anchorSequence);
        const today = this.today();

        let schedule: RecurrenceSchedule | null;

        if (options.dueDate !== undefined) {
            if (!isIsoDate(options.dueDate)) {
                throw new Error("Enter a valid due date.");
            }

            schedule = reanchorSchedule(current, {
                fromSequence,
                dueDate: options.dueDate,
            });
        } else {
            // Cycles from `fromSequence` already fall after every recorded one.
            schedule = resumeSchedule(current, fromSequence, today);
        }

        if (schedule === null) {
            throw new Error("This expense's end date has passed - there is nothing left to resume.");
        }

        const planned = planOccurrenceRows({
            schedule,
            today,
            fromSequence: schedule.anchorSequence,
            lastRecordedScheduledDate: null,
            leadDays: generationLeadDays(expense),
            expectedAmount: expense.expectedAmount,
            currencyId: expense.currencyId,
            newId: this.newId,
        });

        await this.apply({
            kind: "RESUME",
            expenseId,
            schedule: toScheduleFields(expense.frequency, schedule),
            occurrences: planned.rows,
        });

        if (planned.truncated) {
            await this.generateForExpense(expenseId);
        }
    }

    async complete(expenseId: string): Promise<void> {
        await this.apply({ kind: "COMPLETE", expenseId });
    }

    async discontinue(expenseId: string): Promise<void> {
        await this.apply({ kind: "DISCONTINUE", expenseId });
    }

    /** Soft delete - refused while any payment is still linked. */
    async delete(expenseId: string): Promise<void> {
        await this.apply({ kind: "DELETE_EXPENSE", expenseId });
    }

    /**
     * Every cycle of an expense with what it has actually been paid -
     * computed from the linked transactions as they are right now.
     */
    async getOccurrencesWithPayments(
        expenseId: string,
        options: { includeSuperseded?: boolean; currencyCode?: string | null } = {}
    ): Promise<OccurrenceWithPayment[]> {
        const all = await this.occurrences.getByExpenseId(expenseId);
        const occurrences = options.includeSuperseded
            ? all
            : all.filter(occurrence => occurrence.resolution !== "SUPERSEDED");

        return await this.withPayments(occurrences, () => options.currencyCode);
    }

    /**
     * Every live expense with ALL its cycles (replaced ones included, for
     * history) and what each has been paid - three batched reads.
     */
    async getOverview(
        options: { currencyCode?: (currencyId: string) => string | null | undefined } = {}
    ): Promise<{ expense: RecurringExpense; cycles: OccurrenceWithPayment[] }[]> {
        const expenses = await this.expenses.getAll();
        const occurrences = await this.occurrences.getByExpenseIds(expenses.map(e => e.id));
        const cycles = await this.withPayments(occurrences, currencyId =>
            options.currencyCode?.(currencyId)
        );

        const byExpense = new Map<string, OccurrenceWithPayment[]>();

        for (const cycle of cycles) {
            const list = byExpense.get(cycle.occurrence.recurringExpenseId) ?? [];
            list.push(cycle);
            byExpense.set(cycle.occurrence.recurringExpenseId, list);
        }

        return expenses.map(expense => ({
            expense,
            cycles: byExpense.get(expense.id) ?? [],
        }));
    }

    /**
     * One cycle with its payments, read fresh: the payment figures come
     * from the linked transactions as they are now.
     */
    async getOccurrencePaymentDetail(
        occurrenceId: string,
        options: { currencyCode?: string | null } = {}
    ): Promise<OccurrencePaymentDetail | null> {
        const occurrence = await this.occurrences.getById(occurrenceId);

        if (!occurrence) {
            return null;
        }

        const links = await this.links.getByOccurrenceIds([occurrence.id]);
        const transactions = await this.links.getTransactionFacts(links.map(link => link.transactionId));

        return {
            occurrence,
            links,
            transactions,
            payment: computeOccurrencePayment({
                occurrence,
                links,
                transactions,
                currencyCode: options.currencyCode,
                today: this.today(),
            }),
        };
    }

    /**
     * Expense transactions the user may link to this cycle (read only).
     * The user picks one explicitly; linkTransaction() re-checks it.
     */
    async findLinkCandidates(
        occurrence: Pick<RecurringExpenseOccurrence, "currencyId">,
        range: { from: string | null; to: string | null }
    ): Promise<PaymentLinkCandidate[]> {
        return await this.links.findLinkCandidates({
            currencyId: occurrence.currencyId,
            from: range.from,
            to: range.to,
            limit: CANDIDATE_LIMIT,
        });
    }

    private async withPayments(
        occurrences: readonly RecurringExpenseOccurrence[],
        currencyCode: (currencyId: string) => string | null | undefined
    ): Promise<OccurrenceWithPayment[]> {
        const links = await this.links.getByOccurrenceIds(occurrences.map(o => o.id));
        const facts = await this.links.getTransactionFacts(links.map(link => link.transactionId));
        const today = this.today();
        const linksByOccurrence = new Map<string, RecurringExpensePaymentLink[]>();

        for (const link of links) {
            const list = linksByOccurrence.get(link.occurrenceId) ?? [];
            list.push(link);
            linksByOccurrence.set(link.occurrenceId, list);
        }

        return occurrences.map(occurrence => {
            const own = linksByOccurrence.get(occurrence.id) ?? [];

            return {
                occurrence,
                links: own,
                payment: computeOccurrencePayment({
                    occurrence,
                    links: own,
                    transactions: facts,
                    currencyCode: currencyCode(occurrence.currencyId),
                    today,
                }),
            };
        });
    }
}
