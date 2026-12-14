import type {
    Budget,
    BudgetChange,
    BudgetChangeKind,
    BudgetHistory,
    BudgetRowSnapshot,
    BudgetVersion,
    BudgetVersionValues,
    CreateBudgetRequest,
    UpdateBudgetRequest,
} from "../types";
import type {
    BudgetChangeRequest,
    NewBudgetVersion,
} from "../repositories/budgetHistoryAtomic";

import { periodLengthInMonths, toLedgerDate } from "./budgetRecurrence";
import {
    BUDGET_IDENTITY_FIELDS,
    BUDGET_VERSION_FIELDS,
    budgetCoverageEnd,
    budgetPeriodStatus,
    changedRowFields,
    changedVersionFields,
    completedPeriodChanges,
    currentBudgetValues,
    dayAfter,
    dayBefore,
    detectBudgetDrift,
    effectiveValuesAt,
    formatBudgetPeriodRange,
    isBudgetPeriodBoundary,
    liveVersionsOf,
    monthEndOfIndex,
    monthIndexOf,
    monthStartOf,
    monthStartOfIndex,
    normalizeBudgetEndDate,
    normalizeRowSnapshot,
    rowSnapshotOf,
    rowVersionValues,
    sameVersionValues,
    summarizeBudgetPeriods,
    versionValues,
    type BudgetPeriod,
    type BudgetVersionField,
} from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B1 - change planning (pure).
//
// Turns an edit, an undo or a drift resolution into:
//  - a PREVIEW the dialogs show before saving (where the change applies,
//    which completed periods it would alter, what must be confirmed, or
//    why it is blocked), and
//  - the exact REQUEST for the atomic Rust command (rows to supersede,
//    versions to insert, the budget's fixed fields afterwards).
//
// Rules (approved B1 design):
//  - Default edit: amount / threshold / subcategories change from the
//    start of the CURRENT anchored period (EDIT). A same-period edit
//    supersedes that period's version. Before the budget starts, or for a
//    Custom budget (one period), the version is corrected in place
//    (PERIOD_CORRECTION) - a started Custom budget needs confirmation.
//  - Phase B2: the user may select a LATER month instead. It resolves to
//    the start of the anchored period containing it (a quarter or year is
//    never split) and the preview shows that period. The changed fields
//    apply from there onward: later live versions take them too (each is
//    superseded and re-inserted, other values kept); every version before
//    the selected period is untouched. A month in a completed period, or
//    after the budget's coverage, is refused - never moved silently.
//  - A default edit never alters a completed period; the end date can
//    never remove the current period or a completed one. Anything that
//    would, needs Correct All History (CORRECT_ALL) with confirmation of
//    the affected periods.
//  - Category / entity / currency / period type changes need an explicit
//    choice: correct the identity across all history (strong
//    confirmation) or end this budget and start a successor (default: the
//    next period; the current period is an explicit, warned alternative).
//  - Renames are logged with a light confirmation; the start date is
//    fixed; active / inactive keeps the A2 behaviour (STATUS).
//  - Undo reverses the latest change that is not an undo and not already
//    undone, slot by slot, by a NEW compensating change.
//  - Drift (a change made outside history) is resolved only by an
//    explicit choice: apply from the current period, correct all history
//    or discard.
// ---------------------------------------------------------------------

export type BudgetConfirmation =
    | "historical"
    | "rename"
    | "customCorrection"
    | "currentPeriodSuccessor";

export interface BudgetValueChange {
    field: BudgetVersionField;
    from: number | boolean;
    to: number | boolean;
}

export interface BudgetRowChange {
    field: keyof BudgetRowSnapshot;
    from: string | boolean | null;
    to: string | boolean | null;
}

export interface BudgetChangePreview {
    /** null - nothing to save. */
    kind: BudgetChangeKind | null;
    /** Where the change applies, in one sentence. */
    effectiveSummary: string;
    valueChanges: BudgetValueChange[];
    rowChanges: BudgetRowChange[];
    warnings: string[];
    /** Completed periods whose figures the change alters. */
    affectedCompletedPeriods: BudgetPeriod[];
    /** Confirmations this change needs. */
    requires: BudgetConfirmation[];
    /** Of those, the ones not given yet. */
    missing: BudgetConfirmation[];
    /** Set when the change cannot be saved as asked. */
    blockedReason: string | null;
    /** A category / entity / currency / period type change awaits a choice. */
    needsIdentityChoice: boolean;
    identityChanged: boolean;
    /** Ending this budget for a successor is possible. */
    successorAvailable: boolean;
    /** Successor details, when planned. */
    successor?: {
        name: string;
        startDate: string;
        endsOldOn: string;
    };
    /**
     * Phase B2: set when a default edit of a recurring budget's values
     * applies from a selectable month - what was selected and the anchored
     * period it resolves to.
     */
    effectivePeriod?: BudgetEffectivePeriod;
}

export interface BudgetEffectivePeriod {
    /** The month selected (YYYY-MM); the current period's when none was. */
    selectedMonth: string;
    /** The anchored period the change applies from. */
    period: BudgetPeriod;
    /** The earliest month that can be selected (YYYY-MM). */
    earliestMonth: string;
    /** The latest month that can be selected (YYYY-MM), null when open-ended. */
    latestMonth: string | null;
    /** True when the period starts in a different month from the one selected. */
    resolvedToPeriodStart: boolean;
    /** True when the period is later than the current (or first) one. */
    later: boolean;
}

export interface BudgetChangePlan {
    preview: BudgetChangePreview;
    /** null when blocked, awaiting a choice, or nothing changes. */
    request: BudgetChangeRequest | null;
    /** The budget as it would be afterwards (for validation). */
    after: Budget;
    /** The successor budget, when one is created. */
    successor?: Budget;
}

export type IdFactory = () => string;

const VERSION_FIELD_WORDS: Record<BudgetVersionField, string> = {
    amount: "amount",
    alertThreshold: "alert threshold",
    includeChildCategories: "subcategories setting",
};

const defaultIds: IdFactory = () => crypto.randomUUID();

/**
 * Fields a change from a selected period never copies into a LATER
 * scheduled version: each later version keeps its own alert threshold
 * (the approved B2/B3 rule). Other changed fields still apply onward.
 */
const LATER_VERSIONS_KEEP: readonly BudgetVersionField[] = ["alertThreshold"];

export const BUDGET_CHANGE_KIND_LABELS: Record<BudgetChangeKind, string> = {
    MIGRATED: "Recorded at upgrade",
    CREATE: "Created",
    EDIT: "Changed from period",
    PERIOD_CORRECTION: "Corrected",
    CORRECT_ALL: "Corrected all history",
    END_DATE: "End date changed",
    IDENTITY_CORRECTION: "Identity corrected",
    RENAME: "Renamed",
    STATUS: "Status changed",
    ENDED_FOR_SUCCESSOR: "Ended for a successor",
    UNDO: "Undo",
    DRIFT_APPLIED: "Outside change applied",
    DRIFT_CORRECTED: "Outside change applied to all history",
    DRIFT_DISCARDED: "Outside change discarded",
};

// ---------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------

interface Working {
    versions: BudgetVersion[];
    baseline?: { changeId: string; versionId: string };
}

/**
 * The live versions a change works from. A budget without history gets
 * a synthetic baseline - its own values from its start month - which the
 * Rust command writes first, in the same transaction.
 */
function workingVersions(budget: Budget, ids: IdFactory): Working {
    const live = liveVersionsOf(budget);

    if (live.length > 0) {
        return { versions: live };
    }

    const changeId = ids();
    const versionId = ids();

    return {
        versions: [
            {
                id: versionId,
                budgetId: budget.id,
                effectiveFrom: monthStartOf(budget.startDate),
                ...rowVersionValues(budget),
                createdByChangeId: changeId,
                supersededByChangeId: null,
                supersededAt: null,
            },
        ],
        baseline: { changeId, versionId },
    };
}

interface VersionOps {
    supersede: string[];
    insert: NewBudgetVersion[];
}

function emptyOps(): VersionOps {
    return { supersede: [], insert: [] };
}

function withValues(
    version: BudgetVersion,
    changes: Partial<BudgetVersionValues>
): BudgetVersionValues {
    return { ...versionValues(version), ...changes };
}

/** Apply `changes` to every live version. */
function correctEveryVersion(
    versions: readonly BudgetVersion[],
    changes: Partial<BudgetVersionValues>,
    ids: IdFactory
): VersionOps {
    const ops = emptyOps();

    for (const version of versions) {
        const next = withValues(version, changes);

        if (!sameVersionValues(versionValues(version), next)) {
            ops.supersede.push(version.id);
            ops.insert.push({
                id: ids(),
                effectiveFrom: version.effectiveFrom,
                ...next,
            });
        }
    }

    return ops;
}

/**
 * Apply `changes` from period start `slot` onward (EDIT): the slot gets a
 * version with the changed fields, and every LATER live version takes the
 * changed fields too (its other values are kept) - except the fields in
 * `keepLater`, which each later version keeps as it was configured.
 * Versions before the slot are never touched. A version whose values
 * would not change is left live.
 */
function changeFromSlot(
    budget: Budget,
    versions: readonly BudgetVersion[],
    slot: string,
    changes: Partial<BudgetVersionValues>,
    ids: IdFactory,
    keepLater: readonly BudgetVersionField[] = []
): VersionOps {
    const ops = emptyOps();
    const existing = versions.find(v => v.effectiveFrom === slot);
    const base = existing
        ? versionValues(existing)
        : effectiveValuesAt(withVersions(budget, versions), slot);
    const next = { ...base, ...changes };

    if (!sameVersionValues(base, next)) {
        if (existing) {
            ops.supersede.push(existing.id);
        }

        ops.insert.push({ id: ids(), effectiveFrom: slot, ...next });
    }

    const laterChanges: Partial<BudgetVersionValues> = Object.fromEntries(
        Object.entries(changes).filter(([field]) => !keepLater.includes(field as BudgetVersionField))
    );

    for (const later of versions.filter(v => v.effectiveFrom > slot)) {
        const updated = withValues(later, laterChanges);

        if (!sameVersionValues(versionValues(later), updated)) {
            ops.supersede.push(later.id);
            ops.insert.push({ id: ids(), effectiveFrom: later.effectiveFrom, ...updated });
        }
    }

    return ops;
}

function withVersions(
    budget: Budget,
    versions: readonly BudgetVersion[]
): Budget {
    return {
        ...budget,
        history: {
            versions: [...versions],
            lastSeq: budget.history?.lastSeq ?? 0,
            latestSnapshot: budget.history?.latestSnapshot ?? null,
        },
    };
}

function mergeOps(...all: VersionOps[]): VersionOps {
    return {
        supersede: all.flatMap(ops => ops.supersede),
        insert: all.flatMap(ops => ops.insert),
    };
}

/** The live versions after `ops`. */
function versionsAfter(
    budgetId: string,
    versions: readonly BudgetVersion[],
    ops: VersionOps,
    changeId: string
): BudgetVersion[] {
    const superseded = new Set(ops.supersede);

    return [
        ...versions.filter(v => !superseded.has(v.id)),
        ...ops.insert.map(v => ({
            ...v,
            budgetId,
            createdByChangeId: changeId,
            supersededByChangeId: null,
            supersededAt: null,
        })),
    ].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
}

/** Versions that would start after the budget's (new) coverage end. */
function versionsBeyondEnd(
    row: BudgetRowSnapshot,
    versions: readonly BudgetVersion[]
): string[] {
    const end = budgetCoverageEnd(row as Budget);

    return end === null
        ? []
        : versions
              .filter(v => v.effectiveFrom > end && v.effectiveFrom !== monthStartOf(row.startDate))
              .map(v => v.id);
}

/** The budget as it would be after a change. */
function budgetAfter(
    budget: Budget,
    row: BudgetRowSnapshot,
    versions: readonly BudgetVersion[]
): Budget {
    const latest = versions[versions.length - 1];

    return {
        ...budget,
        ...row,
        periodType: row.periodType as Budget["periodType"],
        amount: latest ? Number(latest.amount) : budget.amount,
        alertThreshold: latest ? Number(latest.alertThreshold) : budget.alertThreshold,
        includeChildCategories: latest
            ? Boolean(latest.includeChildCategories)
            : budget.includeChildCategories,
        history: {
            versions: [...versions],
            lastSeq: (budget.history?.lastSeq ?? 0) + 1,
            latestSnapshot: row,
        },
    };
}

function expectedState(budget: Budget, working: Working) {
    return {
        row: rowSnapshotOf(budget),
        amount: Number(budget.amount),
        alertThreshold: Number(budget.alertThreshold),
        includeChildCategories: Boolean(budget.includeChildCategories),
        lastSeq: budget.history?.lastSeq ?? 0,
        liveVersionIds: working.versions.map(v => v.id),
    };
}

function valueChangeList(
    from: BudgetVersionValues,
    to: BudgetVersionValues
): BudgetValueChange[] {
    return changedVersionFields(from, to).map(field => ({
        field,
        from: from[field],
        to: to[field],
    }));
}

function rowChangeList(
    from: BudgetRowSnapshot,
    to: BudgetRowSnapshot
): BudgetRowChange[] {
    return changedRowFields(from, to).map(field => ({
        field,
        from: from[field],
        to: to[field],
    }));
}

function emptyPreview(): BudgetChangePreview {
    return {
        kind: null,
        effectiveSummary: "",
        valueChanges: [],
        rowChanges: [],
        warnings: [],
        affectedCompletedPeriods: [],
        requires: [],
        missing: [],
        blockedReason: null,
        needsIdentityChoice: false,
        identityChanged: false,
        successorAvailable: false,
    };
}

function blocked(
    budget: Budget,
    preview: BudgetChangePreview,
    reason: string
): BudgetChangePlan {
    return {
        preview: { ...preview, blockedReason: reason },
        request: null,
        after: budget,
    };
}

function missingConfirmations(
    requires: readonly BudgetConfirmation[],
    given: Partial<Record<BudgetConfirmation, boolean | undefined>>
): BudgetConfirmation[] {
    return [...new Set(requires)].filter(item => !given[item]);
}

function coverageEndSummary(row: BudgetRowSnapshot): string {
    const end = budgetCoverageEnd(row as Budget);

    if (end === null) {
        return "The budget has no end date.";
    }

    const status = budgetPeriodStatus(row as Budget, end);
    const last = status.current ?? status.last;

    return last && periodLengthInMonths(row.periodType) !== null
        ? `Coverage ends on ${end} (the end of the ${formatBudgetPeriodRange(last)} period).`
        : `Coverage ends on ${end}.`;
}

function periodsWord(periods: readonly BudgetPeriod[]): string {
    return periods.length === 1 ? "1 completed period" : `${periods.length} completed periods`;
}

// ---------------------------------------------------------------------
// Phase B2 - the period a default edit applies from
// ---------------------------------------------------------------------

const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])(-\d{2})?$/;

/** The anchored period of a recurring budget that contains `monthStart`. */
function anchoredPeriodAt(
    budget: Pick<Budget, "startDate" | "periodType">,
    monthStart: string
): BudgetPeriod | null {
    const length = periodLengthInMonths(budget.periodType);

    if (length === null) {
        return null;
    }

    const anchor = monthIndexOf(toLedgerDate(budget.startDate));
    const index = Math.floor((monthIndexOf(monthStart) - anchor) / length);

    if (index < 0) {
        return null;
    }

    return {
        start: monthStartOfIndex(anchor + index * length),
        end: monthEndOfIndex(anchor + (index + 1) * length - 1),
    };
}

function monthLabelOf(monthStart: string): string {
    return formatBudgetPeriodRange({
        start: monthStart,
        end: monthEndOfIndex(monthIndexOf(monthStart)),
    });
}

/**
 * Phase B2: where a default edit of a recurring budget's values applies.
 * `selectedMonth` (YYYY-MM or a date) resolves to the start of the
 * anchored period containing it; without one, the current period (or the
 * first, before the budget starts). A month before that floor, or after
 * the coverage end, is refused with a reason - it is never moved to
 * another month silently. Returns no period for a Custom or ended budget.
 */
export function resolveBudgetEffectivePeriod(
    budget: Pick<Budget, "startDate" | "periodType" | "endDate">,
    today: string,
    selectedMonth: string | null | undefined,
    coverageEnd: string | null = budgetCoverageEnd(budget as Budget)
): { effective: BudgetEffectivePeriod | null; blockedReason: string | null } {
    const status = budgetPeriodStatus(budget as Budget, today);
    const floor =
        status.status === "inProgress"
            ? status.current
            : status.status === "notStarted"
                ? status.first
                : null;

    if (periodLengthInMonths(budget.periodType) === null || floor === null) {
        return { effective: null, blockedReason: null };
    }

    const requested = selectedMonth?.trim() || null;

    if (requested !== null && !MONTH_PATTERN.test(requested)) {
        return { effective: null, blockedReason: "Choose a valid month for the change to apply from." };
    }

    const selectedStart = requested ? `${requested.slice(0, 7)}-01` : floor.start;
    const period = anchoredPeriodAt(budget, selectedStart);

    if (period === null || period.start < floor.start) {
        return {
            effective: null,
            blockedReason:
                status.status === "notStarted"
                    ? `${monthLabelOf(selectedStart)} is before this budget starts. Choose ${formatBudgetPeriodRange(floor)} or a later month.`
                    : `${monthLabelOf(selectedStart)} is in a completed period. A normal change applies from the current period (${formatBudgetPeriodRange(floor)}) or a later one, and completed periods keep their values. Use Correct All History to change completed periods.`,
        };
    }

    const lastPeriod = coverageEnd ? anchoredPeriodAt(budget, monthStartOf(coverageEnd)) : null;
    const effective: BudgetEffectivePeriod = {
        selectedMonth: selectedStart.slice(0, 7),
        period,
        earliestMonth: floor.start.slice(0, 7),
        latestMonth: coverageEnd ? coverageEnd.slice(0, 7) : null,
        resolvedToPeriodStart: period.start !== selectedStart,
        later: period.start > floor.start,
    };

    if (lastPeriod !== null && period.start > lastPeriod.start) {
        return {
            effective,
            blockedReason: `${monthLabelOf(selectedStart)} is after this budget ends (coverage ends on ${coverageEnd}). Choose an earlier month, or extend the end date.`,
        };
    }

    return { effective, blockedReason: null };
}

/** The resolved effective period in words - shown before saving. */
export function describeBudgetEffectivePeriod(
    effective: BudgetEffectivePeriod,
    periodType: string
): string {
    const range = formatBudgetPeriodRange(effective.period);
    const unit =
        periodType === "QUARTERLY" ? "quarter" : periodType === "YEARLY" ? "budget year" : "month";

    return effective.resolvedToPeriodStart
        ? `${monthLabelOf(`${effective.selectedMonth}-01`)} is in the ${range} ${unit}, so the change applies from ${effective.period.start}, the start of that ${unit}. A ${unit} is never split.`
        : `The change applies from ${effective.period.start}, the start of the ${range} ${unit}.`;
}

// ---------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------

/** A recurring budget's end normalized to the end of its last period. */
export function normalizedRequestEndDate(
    startDate: string,
    periodType: string,
    endDate: string | null | undefined
): string | null {
    if (!endDate) {
        return null;
    }

    return normalizeBudgetEndDate({ startDate, periodType } as Budget, endDate);
}

export function planCreate(
    request: CreateBudgetRequest,
    budgetId: string,
    ids: IdFactory = defaultIds
): BudgetChangeRequest {
    const categoryId = request.categoryId || null;
    const row: BudgetRowSnapshot = normalizeRowSnapshot({
        name: request.name.trim(),
        categoryId,
        businessEntityId: request.businessEntityId || null,
        currencyId: request.currencyId,
        periodType: request.periodType,
        startDate: request.startDate,
        endDate: normalizedRequestEndDate(
            request.startDate,
            request.periodType,
            request.endDate
        ),
        isActive: request.isActive ?? true,
    });

    return {
        budgetId,
        create: true,
        change: { id: ids(), kind: "CREATE" },
        rowAfter: row,
        supersedeVersionIds: [],
        insertVersions: [
            {
                id: ids(),
                effectiveFrom: monthStartOf(request.startDate),
                amount: request.amount,
                alertThreshold: request.alertThreshold ?? 80,
                includeChildCategories:
                    categoryId !== null && Boolean(request.includeChildCategories),
            },
        ],
    };
}

// ---------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------

export function planUpdate(
    budget: Budget,
    request: UpdateBudgetRequest,
    today: string,
    ids: IdFactory = defaultIds
): BudgetChangePlan {
    const options = request.historyOptions ?? {};
    const mode = options.mode ?? "default";
    const preview = emptyPreview();

    if (detectBudgetDrift(budget)) {
        return blocked(
            budget,
            preview,
            "This budget was changed outside its version history. Resolve that change from View Budget first."
        );
    }

    const beforeRow = rowSnapshotOf(budget);
    const categoryId = request.categoryId || null;

    // End date: a changed recurring end is normalized to the end of its
    // last whole period; an untouched one is kept exactly as stored.
    const requestedEnd = request.endDate ? toLedgerDate(request.endDate) : null;
    const endTouched = requestedEnd !== (budget.endDate ? toLedgerDate(budget.endDate) : null);

    const rowAfter = normalizeRowSnapshot({
        name: request.name.trim(),
        categoryId,
        businessEntityId: request.businessEntityId || null,
        currencyId: request.currencyId,
        periodType: request.periodType,
        startDate: request.startDate,
        endDate: endTouched
            ? normalizedRequestEndDate(beforeRow.startDate, request.periodType, requestedEnd)
            : beforeRow.endDate,
        isActive: request.isActive ?? true,
    });

    if (toLedgerDate(rowAfter.startDate) !== toLedgerDate(beforeRow.startDate)) {
        return blocked(
            budget,
            preview,
            "A budget's start date is fixed. To budget from a different date, end this budget and create a new one."
        );
    }

    rowAfter.startDate = beforeRow.startDate;

    const status = budgetPeriodStatus(budget, today);
    const currentValues = currentBudgetValues(budget, today);
    const requestedValues: BudgetVersionValues = {
        amount: request.amount,
        alertThreshold: request.alertThreshold ?? 80,
        includeChildCategories:
            categoryId !== null &&
            Boolean(request.includeChildCategories ?? currentValues.includeChildCategories),
    };

    const valueChanges = valueChangeList(currentValues, requestedValues);
    const changedValues: Partial<BudgetVersionValues> = Object.fromEntries(
        valueChanges.map(change => [change.field, change.to])
    );
    const rowChanges = rowChangeList(beforeRow, rowAfter);
    const identityChanged = rowChanges.some(change =>
        BUDGET_IDENTITY_FIELDS.includes(change.field)
    );
    const renamed = rowChanges.some(change => change.field === "name");
    const endChanged = rowChanges.some(change => change.field === "endDate");
    const statusChanged = rowChanges.some(change => change.field === "isActive");
    const recurring = periodLengthInMonths(budget.periodType) !== null;

    preview.valueChanges = valueChanges;
    preview.rowChanges = rowChanges;
    preview.identityChanged = identityChanged;
    preview.successorAvailable =
        status.status === "inProgress" && recurring;

    if (valueChanges.length === 0 && rowChanges.length === 0) {
        preview.effectiveSummary = "Nothing has changed.";

        return { preview, request: null, after: budget };
    }

    if (identityChanged && !options.identityMode) {
        preview.needsIdentityChoice = true;
        preview.effectiveSummary =
            "The category, business entity, currency or period type changed. Choose how to apply it.";

        return { preview, request: null, after: budget };
    }

    if (identityChanged && options.identityMode === "successor") {
        return planSuccessor(budget, request, requestedValues, today, ids, preview);
    }

    const working = workingVersions(budget, ids);
    const changeId = ids();
    const requires: BudgetConfirmation[] = [];
    const warnings: string[] = [];
    let kind: BudgetChangeKind;
    let summary: string;
    let valueOps = emptyOps();

    const correcting = mode === "correctAll";

    // --- B2: the period a default edit of the values applies from ---
    let effectivePeriod: BudgetEffectivePeriod | null = null;

    if (valueChanges.length > 0 && !correcting && !identityChanged && recurring) {
        const resolved = resolveBudgetEffectivePeriod(
            budget,
            today,
            options.effectiveMonth,
            budgetCoverageEnd(rowAfter as Budget)
        );

        effectivePeriod = resolved.effective;

        if (resolved.effective) {
            preview.effectivePeriod = resolved.effective;
        }

        if (resolved.blockedReason) {
            return blocked(budget, preview, resolved.blockedReason);
        }
    }

    // Before the budget starts, a change from its first period corrects it.
    const fromFirstPeriod =
        status.status === "notStarted" &&
        (effectivePeriod === null || effectivePeriod.period.start === status.first.start);

    // --- versioned values ---
    if (valueChanges.length > 0) {
        if (correcting) {
            valueOps = correctEveryVersion(working.versions, changedValues, ids);
        } else if (fromFirstPeriod) {
            valueOps = correctEveryVersion(working.versions, changedValues, ids);
        } else if (!recurring && status.status === "inProgress") {
            valueOps = correctEveryVersion(working.versions, changedValues, ids);
            requires.push("customCorrection");
        } else if (effectivePeriod !== null) {
            // A later scheduled version keeps its own alert threshold.
            valueOps = changeFromSlot(
                budget,
                working.versions,
                effectivePeriod.period.start,
                changedValues,
                ids,
                LATER_VERSIONS_KEEP
            );
        } else {
            return blocked(
                budget,
                preview,
                "This budget has ended, so a change would rewrite completed periods. Use Correct All History."
            );
        }
    }

    // B2: the values asked for may already apply from the selected period.
    if (
        valueChanges.length > 0 &&
        rowChanges.length === 0 &&
        valueOps.supersede.length === 0 &&
        valueOps.insert.length === 0
    ) {
        preview.effectiveSummary = effectivePeriod
            ? `These values already apply from the ${formatBudgetPeriodRange(effectivePeriod.period)} period onward. Nothing to save.`
            : "Nothing has changed.";

        return { preview, request: null, after: budget };
    }

    // --- identity correction: the versions must fit a new period type ---
    if (identityChanged) {
        const interim = versionsAfter(budget.id, working.versions, valueOps, changeId);
        const shape = { startDate: rowAfter.startDate, periodType: rowAfter.periodType };

        if (rowAfter.periodType === "CUSTOM" && interim.length > 1) {
            return blocked(
                budget,
                preview,
                "This budget has several versions, so it cannot become a single-period Custom budget. End it and create a new budget instead."
            );
        }

        const misfit = interim.find(v => !isBudgetPeriodBoundary(shape as Budget, v.effectiveFrom));

        if (misfit) {
            return blocked(
                budget,
                preview,
                `The version from ${misfit.effectiveFrom} does not start on a ${rowAfter.periodType.toLowerCase()} period boundary. End this budget and create a new one instead.`
            );
        }

        if (rowChanges.some(change => change.field === "currencyId")) {
            warnings.push(
                "Changing the currency keeps every amount as the same number. No exchange conversion is made."
            );
        }

        warnings.push(
            "Correcting the identity changes every period of this budget's history: its actual spending is recalculated for the new category, business entity, currency or period type."
        );
        requires.push("historical");
    }

    // --- versions past a new end ---
    const interimVersions = versionsAfter(budget.id, working.versions, valueOps, changeId);
    const beyondEnd = versionsBeyondEnd(rowAfter, interimVersions);
    // A version this change would itself insert past the new end is simply
    // not inserted; an existing one is retired (superseded, kept).
    const insertedIds = new Set(valueOps.insert.map(v => v.id));
    const beyondEndIds = new Set(beyondEnd);
    const ops = mergeOps(
        { supersede: valueOps.supersede, insert: valueOps.insert.filter(v => !beyondEndIds.has(v.id)) },
        { supersede: beyondEnd.filter(id => !insertedIds.has(id)), insert: [] }
    );
    const finalVersions = versionsAfter(budget.id, working.versions, ops, changeId);
    const after = budgetAfter(budget, rowAfter, finalVersions);
    const affected = completedPeriodChanges(budget, after, today);

    // --- kind and summary ---
    if (identityChanged) {
        kind = "IDENTITY_CORRECTION";
        summary = "Identity correction: the changed details apply to the whole budget, across all history.";
    } else if (correcting) {
        kind = "CORRECT_ALL";
        summary = "Correct All History: the changed values apply to every period of this budget.";
        requires.push("historical");
    } else if (valueChanges.length > 0) {
        if (fromFirstPeriod) {
            kind = "PERIOD_CORRECTION";
            summary = "The budget has not started yet, so its values are corrected from its first period.";
        } else if (!recurring) {
            kind = "PERIOD_CORRECTION";
            summary = `A custom budget has one period (${formatBudgetPeriodRange(status.first)}); saving corrects it.`;
        } else {
            const from = effectivePeriod as BudgetEffectivePeriod;
            const floor = status.current ?? status.first;

            kind = "EDIT";
            summary = from.later
                ? `Applies from the ${formatBudgetPeriodRange(from.period)} period (${from.period.start}) onward. Earlier periods, including the ${status.current ? "current" : "first"} period (${formatBudgetPeriodRange(floor)}), keep their existing values.`
                : `Applies from the ${formatBudgetPeriodRange(from.period)} period (${from.period.start}) onward. Earlier periods keep their values.`;

            const laterSlots = [
                ...new Set(
                    working.versions
                        .filter(v => v.effectiveFrom > from.period.start && valueOps.supersede.includes(v.id))
                        .map(v => v.effectiveFrom)
                ),
            ];

            if (laterSlots.length > 0) {
                const fields = BUDGET_VERSION_FIELDS.filter(
                    field => field in changedValues && !LATER_VERSIONS_KEEP.includes(field)
                )
                    .map(field => VERSION_FIELD_WORDS[field])
                    .join(", ");

                warnings.push(
                    `Values already scheduled from ${laterSlots.join(", ")} also take the new ${fields}; their other values are kept. The replaced versions stay in history.`
                );
            }

            const keptThresholdSlots = working.versions
                .filter(v => v.effectiveFrom > from.period.start)
                .map(v => v.effectiveFrom);

            if ("alertThreshold" in changedValues && keptThresholdSlots.length > 0) {
                warnings.push(
                    `Values already scheduled from ${keptThresholdSlots.join(", ")} keep their own alert threshold.`
                );
            }
        }
    } else if (endChanged) {
        kind = "END_DATE";
        summary = coverageEndSummary(rowAfter);
    } else if (renamed) {
        kind = "RENAME";
        summary = "The budget is renamed. Its figures do not change.";
    } else if (statusChanged) {
        kind = "STATUS";
        summary = rowAfter.isActive
            ? "The budget becomes active and counts in totals again."
            : "The budget becomes inactive: it stays visible but leaves every total (as before).";
    } else {
        kind = "EDIT";
        summary = "";
    }

    if (endChanged && kind !== "END_DATE") {
        summary = `${summary} ${coverageEndSummary(rowAfter)}`;
    }

    if (renamed) {
        requires.push("rename");
    }

    // A started Custom budget whose single period changes - its end date
    // too - is a correction that needs confirmation.
    if (!recurring && status.status !== "notStarted" && endChanged) {
        requires.push("customCorrection");
    }

    // --- default edits never touch history ---
    if (!correcting && !identityChanged) {
        const newEnd = budgetCoverageEnd(rowAfter as Budget);

        if (
            status.status === "inProgress" &&
            status.current?.end &&
            newEnd !== null &&
            newEnd < status.current.end
        ) {
            return blocked(
                budget,
                { ...preview, affectedCompletedPeriods: affected },
                "A normal change cannot remove the current period or a completed one. Use Correct All History to end the budget earlier."
            );
        }

        if (affected.length > 0) {
            return blocked(
                budget,
                { ...preview, affectedCompletedPeriods: affected },
                `This change would alter ${periodsWord(affected)} (${summarizeBudgetPeriods(affected)}). Use Correct All History.`
            );
        }
    }

    if (affected.length > 0) {
        warnings.push(
            `Completed periods that will change: ${summarizeBudgetPeriods(affected)}.`
        );
    }

    if (beyondEnd.length > 0) {
        warnings.push(
            "Versions that would start after the new end date are retired (kept in history)."
        );
    }

    const confirmations = {
        historical: options.confirmHistoricalChange,
        rename: options.confirmRename,
        customCorrection: options.confirmCustomCorrection,
        currentPeriodSuccessor: options.confirmCurrentPeriodSuccessor,
    };

    const finalPreview: BudgetChangePreview = {
        ...preview,
        kind,
        effectiveSummary: summary.trim(),
        warnings,
        affectedCompletedPeriods: affected,
        requires: [...new Set(requires)],
        missing: missingConfirmations(requires, confirmations),
    };

    return {
        preview: finalPreview,
        request: {
            budgetId: budget.id,
            expected: expectedState(budget, working),
            baseline: working.baseline,
            change: {
                id: changeId,
                kind: kind as Exclude<BudgetChangeKind, "MIGRATED">,
                effectiveFrom:
                    kind === "EDIT" && effectivePeriod ? effectivePeriod.period.start : null,
            },
            rowAfter,
            supersedeVersionIds: ops.supersede,
            insertVersions: ops.insert,
        },
        after,
    };
}

function planSuccessor(
    budget: Budget,
    request: UpdateBudgetRequest,
    values: BudgetVersionValues,
    today: string,
    ids: IdFactory,
    preview: BudgetChangePreview
): BudgetChangePlan {
    const options = request.historyOptions ?? {};
    const status = budgetPeriodStatus(budget, today);

    if (!preview.successorAvailable || !status.current?.end) {
        return blocked(
            budget,
            preview,
            periodLengthInMonths(budget.periodType) === null
                ? "A custom budget has one period. Correct it, or create a separate new budget."
                : "Only a budget in progress can be ended for a successor. Correct its identity instead, or create a separate new budget."
        );
    }

    const fromCurrent = options.successorStart === "current";
    const successorStart = fromCurrent
        ? status.current.start
        : dayAfter(status.current.end);
    const oldEnd = budgetCoverageEnd(budget);

    if (oldEnd !== null && successorStart > oldEnd) {
        return blocked(
            budget,
            preview,
            "This budget ends with its current period, so there is no later period to hand over. Choose the current period, or create a separate new budget."
        );
    }

    const working = workingVersions(budget, ids);
    const changeId = ids();
    const successorId = ids();
    const successorChangeId = ids();
    const beforeRow = rowSnapshotOf(budget);
    const oldRow: BudgetRowSnapshot = { ...beforeRow, endDate: dayBefore(successorStart) };
    const categoryId = request.categoryId || null;

    const requestedEnd = request.endDate ? toLedgerDate(request.endDate) : null;

    if (requestedEnd !== null && requestedEnd < successorStart) {
        return blocked(
            budget,
            preview,
            `The new budget starts on ${successorStart}, after the end date entered. Change or clear the end date.`
        );
    }

    const successorRow = normalizeRowSnapshot({
        name: request.name.trim(),
        categoryId,
        businessEntityId: request.businessEntityId || null,
        currencyId: request.currencyId,
        periodType: request.periodType,
        startDate: successorStart,
        endDate: normalizedRequestEndDate(successorStart, request.periodType, requestedEnd),
        isActive: request.isActive ?? true,
    });

    const successorVersion: NewBudgetVersion = {
        id: ids(),
        effectiveFrom: successorStart,
        amount: values.amount,
        alertThreshold: values.alertThreshold,
        includeChildCategories: categoryId !== null && values.includeChildCategories,
    };

    const ops: VersionOps = {
        supersede: working.versions
            .filter(v => v.effectiveFrom >= successorStart && v.effectiveFrom !== monthStartOf(budget.startDate))
            .map(v => v.id),
        insert: [],
    };
    const after = budgetAfter(
        budget,
        oldRow,
        versionsAfter(budget.id, working.versions, ops, changeId)
    );
    const successor: Budget = {
        id: successorId,
        ...successorRow,
        periodType: successorRow.periodType as Budget["periodType"],
        amount: successorVersion.amount,
        alertThreshold: successorVersion.alertThreshold,
        includeChildCategories: successorVersion.includeChildCategories,
        createdAt: "",
        updatedAt: "",
        history: {
            versions: [
                {
                    ...successorVersion,
                    budgetId: successorId,
                    createdByChangeId: successorChangeId,
                    supersededByChangeId: null,
                    supersededAt: null,
                },
            ],
            lastSeq: 1,
            latestSnapshot: successorRow,
        },
    };

    const requires: BudgetConfirmation[] = [];
    const warnings: string[] = [];

    if (fromCurrent) {
        requires.push("currentPeriodSuccessor");
        warnings.push(
            `The current period (${formatBudgetPeriodRange(status.current)}) moves from "${budget.name}" to the new budget, including the spending already recorded in it.`
        );
    }

    const affected = completedPeriodChanges(budget, after, today);

    return {
        preview: {
            ...preview,
            kind: "ENDED_FOR_SUCCESSOR",
            effectiveSummary: `"${budget.name}" ends on ${oldRow.endDate}. A new budget "${successorRow.name}" starts on ${successorStart}. Completed periods are unchanged.`,
            warnings,
            affectedCompletedPeriods: affected,
            requires,
            missing: missingConfirmations(requires, {
                currentPeriodSuccessor: options.confirmCurrentPeriodSuccessor,
            }),
            successor: {
                name: successorRow.name,
                startDate: successorStart,
                endsOldOn: oldRow.endDate as string,
            },
        },
        request: {
            budgetId: budget.id,
            expected: expectedState(budget, working),
            baseline: working.baseline,
            change: {
                id: changeId,
                kind: "ENDED_FOR_SUCCESSOR",
                relatedBudgetId: successorId,
            },
            rowAfter: oldRow,
            supersedeVersionIds: ops.supersede,
            insertVersions: [],
            successor: {
                budgetId: successorId,
                row: successorRow,
                changeId: successorChangeId,
                version: successorVersion,
            },
        },
        after,
        successor,
    };
}

// ---------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------

const NOT_UNDOABLE: readonly BudgetChangeKind[] = ["MIGRATED", "CREATE"];

/**
 * The change Undo Last Change reverses: the latest change that is not
 * itself an undo, not already undone and not a discarded outside change.
 * null when the walk back reaches the budget's creation / baseline.
 */
export function findUndoTarget(history: BudgetHistory): BudgetChange | null {
    const undone = new Set(
        history.changes
            .map(change => change.undoesChangeId)
            .filter((id): id is string => Boolean(id))
    );

    const ordered = [...history.changes].sort((a, b) => b.seq - a.seq);

    for (const change of ordered) {
        if (
            change.kind === "UNDO" ||
            change.kind === "DRIFT_DISCARDED" ||
            undone.has(change.id)
        ) {
            continue;
        }

        return NOT_UNDOABLE.includes(change.kind) ? null : change;
    }

    return null;
}

export function planUndo(
    budget: Budget,
    history: BudgetHistory,
    today: string,
    options: { confirmHistoricalChange?: boolean; liveBudgetIds?: ReadonlySet<string> } = {},
    ids: IdFactory = defaultIds
): BudgetChangePlan & { target: BudgetChange | null } {
    const preview = emptyPreview();

    if (detectBudgetDrift(budget)) {
        return {
            ...blocked(budget, preview, "This budget was changed outside its version history. Resolve that change first."),
            target: null,
        };
    }

    const target = findUndoTarget(history);

    if (!target) {
        return {
            ...blocked(budget, preview, "There is no change to undo."),
            target: null,
        };
    }

    if (
        target.kind === "ENDED_FOR_SUCCESSOR" &&
        target.relatedBudgetId &&
        options.liveBudgetIds?.has(target.relatedBudgetId)
    ) {
        return {
            ...blocked(budget, preview, "Delete the successor budget before undoing the change that ended this one."),
            target,
        };
    }

    const live = history.versions.filter(v => !v.supersededAt);
    const inserted = history.versions.filter(v => v.createdByChangeId === target.id);
    const replaced = history.versions.filter(v => v.supersededByChangeId === target.id);
    const slots = [...new Set([...inserted, ...replaced].map(v => v.effectiveFrom))].sort();

    const changeId = ids();
    const ops = emptyOps();

    for (const slot of slots) {
        const current = live.find(v => v.effectiveFrom === slot);
        const wrote = inserted.find(v => v.effectiveFrom === slot);
        const restored = replaced.find(v => v.effectiveFrom === slot);

        const unchangedSince = wrote
            ? current !== undefined && sameVersionValues(versionValues(current), versionValues(wrote))
            : current === undefined;

        if (!unchangedSince) {
            return {
                ...blocked(budget, preview, "This change cannot be undone exactly: the budget was changed again since. Edit it instead."),
                target,
            };
        }

        if (current) {
            ops.supersede.push(current.id);
        }

        if (restored) {
            ops.insert.push({ id: ids(), effectiveFrom: slot, ...versionValues(restored) });
        }
    }

    // Fixed fields: restore what the change altered, if still as it left them.
    const currentRow = rowSnapshotOf(budget);
    let rowAfter = currentRow;

    if (target.before && target.after) {
        const altered = changedRowFields(target.before, target.after);
        const changedSince = altered.some(
            field => normalizeRowSnapshot(target.after as BudgetRowSnapshot)[field] !== currentRow[field]
        );

        if (changedSince) {
            return {
                ...blocked(budget, preview, "This change cannot be undone exactly: the budget's details were changed again since."),
                target,
            };
        }

        rowAfter = { ...currentRow };

        for (const field of altered) {
            (rowAfter as unknown as Record<string, unknown>)[field] = normalizeRowSnapshot(target.before)[field];
        }
    }

    const finalVersions = versionsAfter(budget.id, live, ops, changeId);

    if (finalVersions.length === 0) {
        return {
            ...blocked(budget, preview, "This change cannot be undone: it would leave the budget without values."),
            target,
        };
    }

    const after = budgetAfter(budget, rowAfter, finalVersions);
    const affected = completedPeriodChanges(budget, after, today);
    const requires: BudgetConfirmation[] = affected.length > 0 ? ["historical"] : [];

    return {
        target,
        preview: {
            ...preview,
            kind: "UNDO",
            effectiveSummary: `Undo "${BUDGET_CHANGE_KIND_LABELS[target.kind]}" (change ${target.seq}). A new compensating change is recorded; nothing is deleted.`,
            valueChanges: [],
            rowChanges: rowChangeList(currentRow, rowAfter),
            warnings:
                affected.length > 0
                    ? [`Completed periods that will change: ${summarizeBudgetPeriods(affected)}.`]
                    : [],
            affectedCompletedPeriods: affected,
            requires,
            missing: missingConfirmations(requires, {
                historical: options.confirmHistoricalChange,
            }),
        },
        request: {
            budgetId: budget.id,
            expected: expectedState(budget, { versions: live }),
            change: { id: changeId, kind: "UNDO", undoesChangeId: target.id },
            rowAfter,
            supersedeVersionIds: ops.supersede,
            insertVersions: ops.insert,
        },
        after,
    };
}

// ---------------------------------------------------------------------
// Drift
// ---------------------------------------------------------------------

export type BudgetDriftChoice = "applyFromCurrent" | "correctAll" | "discard";

export function planDriftResolution(
    budget: Budget,
    choice: BudgetDriftChoice,
    today: string,
    options: { confirmHistoricalChange?: boolean; confirmCustomCorrection?: boolean } = {},
    ids: IdFactory = defaultIds
): BudgetChangePlan {
    const preview = emptyPreview();
    const drift = detectBudgetDrift(budget);

    if (!drift) {
        return blocked(budget, preview, "This budget has no change made outside its history.");
    }

    const live = liveVersionsOf(budget);
    const changeId = ids();
    const external: Partial<BudgetVersionValues> = Object.fromEntries(
        drift.versionFields.map(field => [field, drift.externalValues[field]])
    );
    // What history recorded before the outside change - the state every
    // choice is measured against.
    const recorded: Budget = {
        ...budget,
        ...drift.recordedRow,
        periodType: drift.recordedRow.periodType as Budget["periodType"],
        ...drift.recordedValues,
    };

    const status = budgetPeriodStatus(budget, today);
    const recurring = periodLengthInMonths(budget.periodType) !== null;
    const requires: BudgetConfirmation[] = [];
    let ops = emptyOps();
    let rowAfter: BudgetRowSnapshot;
    let kind: BudgetChangeKind;
    let summary: string;

    if (choice === "discard") {
        kind = "DRIFT_DISCARDED";
        rowAfter = drift.recordedRow;
        summary = "The outside change is discarded: the budget's details and values return to what its history recorded.";
    } else if (choice === "correctAll") {
        kind = "DRIFT_CORRECTED";
        rowAfter = drift.externalRow;
        ops = correctEveryVersion(live, external, ids);
        summary = "The outside values apply to every period of this budget (Correct All History).";
        requires.push("historical");
    } else {
        kind = "DRIFT_APPLIED";
        rowAfter = drift.externalRow;

        if (drift.versionFields.length > 0) {
            if (status.status === "notStarted") {
                ops = correctEveryVersion(live, external, ids);
            } else if (!recurring && status.status === "inProgress") {
                ops = correctEveryVersion(live, external, ids);
                requires.push("customCorrection");
            } else if (status.status === "inProgress" && status.current) {
                ops = changeFromSlot(budget, live, status.current.start, external, ids);
            } else {
                return blocked(
                    budget,
                    preview,
                    "This budget has ended, so there is no current period. Choose Correct all history or Discard."
                );
            }
        }

        summary =
            status.current && recurring && drift.versionFields.length > 0
                ? `The outside values apply from the ${formatBudgetPeriodRange(status.current)} period onward; earlier periods keep their recorded values.`
                : "The outside change is accepted as it is.";
    }

    const finalVersions = versionsAfter(budget.id, live, ops, changeId);
    const after = budgetAfter(budget, rowAfter, finalVersions);
    const affected = completedPeriodChanges(recorded, after, today);

    if (kind === "DRIFT_APPLIED" && affected.length > 0) {
        requires.push("historical");
    }

    const warnings: string[] = [];

    if (drift.rowFields.length > 0 && choice !== "discard") {
        warnings.push(
            "Details changed outside history (name, category, entity, currency, period type, dates or status) apply to the whole budget."
        );
    }

    if (affected.length > 0) {
        warnings.push(`Completed periods that will change: ${summarizeBudgetPeriods(affected)}.`);
    }

    return {
        preview: {
            ...preview,
            kind,
            effectiveSummary: summary,
            valueChanges: valueChangeList(drift.recordedValues, drift.externalValues),
            rowChanges: rowChangeList(drift.recordedRow, drift.externalRow),
            warnings,
            affectedCompletedPeriods: affected,
            requires: [...new Set(requires)],
            missing: missingConfirmations(requires, {
                historical: options.confirmHistoricalChange,
                customCorrection: options.confirmCustomCorrection,
            }),
        },
        request: {
            budgetId: budget.id,
            expected: expectedState(budget, { versions: live }),
            change: { id: changeId, kind: kind as Exclude<BudgetChangeKind, "MIGRATED"> },
            rowAfter,
            supersedeVersionIds: ops.supersede,
            insertVersions: ops.insert,
        },
        after,
    };
}

// ---------------------------------------------------------------------
// History view
// ---------------------------------------------------------------------

export interface BudgetChangeSummary {
    change: BudgetChange;
    label: string;
    undone: boolean;
    /** Version slots this change wrote: values before -> after. */
    versionChanges: {
        effectiveFrom: string;
        before: BudgetVersionValues | null;
        after: BudgetVersionValues | null;
    }[];
    rowChanges: BudgetRowChange[];
}

/** Every change, newest first, with what it did. */
export function summarizeBudgetHistory(
    history: BudgetHistory
): BudgetChangeSummary[] {
    const undone = new Set(
        history.changes.map(c => c.undoesChangeId).filter(Boolean) as string[]
    );

    return [...history.changes]
        .sort((a, b) => b.seq - a.seq)
        .map(change => {
            const inserted = history.versions.filter(v => v.createdByChangeId === change.id);
            const replaced = history.versions.filter(v => v.supersededByChangeId === change.id);
            const slots = [...new Set([...inserted, ...replaced].map(v => v.effectiveFrom))].sort();

            return {
                change,
                label: BUDGET_CHANGE_KIND_LABELS[change.kind] ?? change.kind,
                undone: undone.has(change.id),
                versionChanges: slots.map(slot => {
                    const before = replaced.find(v => v.effectiveFrom === slot);
                    const after = inserted.find(v => v.effectiveFrom === slot);

                    return {
                        effectiveFrom: slot,
                        before: before ? versionValues(before) : null,
                        after: after ? versionValues(after) : null,
                    };
                }),
                rowChanges:
                    change.before && change.after
                        ? rowChangeList(change.before, change.after)
                        : [],
            };
        });
}
