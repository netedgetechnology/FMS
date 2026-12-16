// ---------------------------------------------------------------------
// Recurring Expenses - Phase 1: recurrence and due-date calculation
//
// Pure: no database, no clock (every "today" is passed in), no I/O.
// Dates are plain calendar dates, "YYYY-MM-DD" - the format stored in
// every FinWea date column - and all arithmetic is done on whole UTC
// days, so a time zone or daylight-saving change can never move a date.
//
// The rules:
//
//  - Frequencies MONTHLY / QUARTERLY / HALF_YEARLY / YEARLY are fixed
//    intervals (1, 3, 6 months / 1 year). CUSTOM takes an interval value
//    and a unit (DAY, WEEK, MONTH, YEAR): every 45 days, every 2 months,
//    every 18 months, every 3 years.
//
//  - Calendar, not 30-day, months. Every due date is counted FROM THE
//    SCHEDULE'S ANCHOR (occurrence n = anchor + n x interval), never
//    from the previous due date, so a short month never drags later
//    dates down: 31 Jan monthly -> 28/29 Feb -> 31 Mar -> 30 Apr -> 31
//    May. A day the target month lacks clamps to its last day (a
//    29 Feb yearly date falls on 28 Feb in common years and on 29 Feb
//    again in leap years). This is the clamping rule of the loan EMI
//    schedule (EMIScheduleGenerator.addMonthsOnDay) - NOT its private
//    addMonths, which overflows (31 Jan + 1 month = 3 Mar).
//
//  - The day of month the schedule keeps (anchorDayOfMonth) is stored
//    separately from the anchor date, so a schedule restarted from a
//    clamped date (28 Feb of a 31st schedule, e.g. on resume) still
//    returns to the 31st.
//
//  - Occurrences are numbered (sequence, from 1). A schedule describes
//    occurrences from `anchorSequence` on. When the recurrence, or the
//    next due date "for this and later occurrences", changes, the
//    schedule is re-anchored at the first occurrence that is not yet
//    recorded (reanchorSchedule): earlier occurrences keep the amounts
//    and dates already stored for them - this module never recomputes
//    them.
//
//  - The end date is inclusive: no occurrence is due after it.
//
//  - Generation is date-driven (Recurring Expenses decision, Option A):
//    every cycle due on or before a horizon is generated whether or not
//    earlier cycles were paid, plus the next cycle after it, so unpaid
//    cycles stay individually visible as overdue and there is always a
//    next due date while the schedule runs.
// ---------------------------------------------------------------------

export const RECURRENCE_FREQUENCIES = [
    "MONTHLY",
    "QUARTERLY",
    "HALF_YEARLY",
    "YEARLY",
    "CUSTOM",
] as const;

export type RecurrenceFrequency = (typeof RECURRENCE_FREQUENCIES)[number];

export const RECURRENCE_INTERVAL_UNITS = [
    "DAY",
    "WEEK",
    "MONTH",
    "YEAR",
] as const;

export type RecurrenceIntervalUnit = (typeof RECURRENCE_INTERVAL_UNITS)[number];

export interface RecurrenceInterval {
    unit: RecurrenceIntervalUnit;
    /** A whole number, at least 1. */
    value: number;
}

/** The fixed interval of every non-custom frequency. */
export const PRESET_INTERVALS: Readonly<
    Record<Exclude<RecurrenceFrequency, "CUSTOM">, RecurrenceInterval>
> = {
    MONTHLY: { unit: "MONTH", value: 1 },
    QUARTERLY: { unit: "MONTH", value: 3 },
    HALF_YEARLY: { unit: "MONTH", value: 6 },
    YEARLY: { unit: "YEAR", value: 1 },
};

/**
 * The largest interval value per unit - each about 50 years, a sanity
 * bound so a typing slip (every 3000 years) is refused.
 */
export const MAX_INTERVAL_VALUE: Readonly<Record<RecurrenceIntervalUnit, number>> = {
    DAY: 18_250,
    WEEK: 2_600,
    MONTH: 600,
    YEAR: 50,
};

/** Reminder lead times offered as presets (days before the due date). */
export const REMINDER_LEAD_DAY_PRESETS = [1, 3, 7, 15, 30] as const;

/** A custom reminder lead time may be any whole number of days up to this. */
export const MAX_REMINDER_LEAD_DAYS = 365;

/** Occurrences returned by one generation call at most (see `truncated`). */
export const DEFAULT_MAX_OCCURRENCES = 500;

const MIN_YEAR = 1000;
const MAX_YEAR = 9999;
const MS_PER_DAY = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// ---------------------------------------------------------------------
// Calendar dates
// ---------------------------------------------------------------------

interface DateParts {
    year: number;
    /** 1-12 */
    month: number;
    day: number;
}

function parseParts(value: string): DateParts | null {
    const match = ISO_DATE.exec(value);

    if (!match) {
        return null;
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12) {
        return null;
    }

    if (day < 1 || day > daysInMonth(year, month)) {
        return null;
    }

    return { year, month, day };
}

function partsOf(value: string): DateParts {
    const parts = parseParts(value);

    if (!parts) {
        throw new RangeError(`Not a valid date (YYYY-MM-DD): "${value}".`);
    }

    return parts;
}

function formatParts({ year, month, day }: DateParts): string {
    return [
        String(year).padStart(4, "0"),
        String(month).padStart(2, "0"),
        String(day).padStart(2, "0"),
    ].join("-");
}

function epochDay({ year, month, day }: DateParts): number {
    return Math.round(Date.UTC(year, month - 1, day) / MS_PER_DAY);
}

/** The date `days` after 1970-01-01, or null outside years 1000-9999. */
function fromEpochDay(days: number): string | null {
    const date = new Date(days * MS_PER_DAY);
    const year = date.getUTCFullYear();

    if (year < MIN_YEAR || year > MAX_YEAR) {
        return null;
    }

    return formatParts({
        year,
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
    });
}

/** Whether `value` is a real calendar date "YYYY-MM-DD" (years 1000-9999). */
export function isIsoDate(value: unknown): value is string {
    return typeof value === "string" && parseParts(value) !== null;
}

export function isLeapYear(year: number): boolean {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Days in `month` (1-12) of `year`. */
export function daysInMonth(year: number, month: number): number {
    if (month === 2) {
        return isLeapYear(year) ? 29 : 28;
    }

    return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** `to` minus `from` in whole days (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
    return epochDay(partsOf(to)) - epochDay(partsOf(from));
}

/** `date` moved by `days` (may be negative); null outside years 1000-9999. */
export function addDays(date: string, days: number): string | null {
    if (!Number.isInteger(days)) {
        throw new RangeError("Days must be a whole number.");
    }

    return fromEpochDay(epochDay(partsOf(date)) + days);
}

/**
 * The date `months` calendar months after `date`'s month, on `dayOfMonth`
 * (default: `date`'s own day) - clamped to the target month's last day.
 * Null outside years 1000-9999.
 */
export function addMonthsClamped(
    date: string,
    months: number,
    dayOfMonth?: number
): string | null {
    if (!Number.isInteger(months)) {
        throw new RangeError("Months must be a whole number.");
    }

    const parts = partsOf(date);
    const day = dayOfMonth ?? parts.day;

    if (!Number.isInteger(day) || day < 1 || day > 31) {
        throw new RangeError("Day of month must be a whole number from 1 to 31.");
    }

    const index = parts.year * 12 + (parts.month - 1) + months;
    const year = Math.floor(index / 12);
    const month = index - year * 12 + 1;

    if (year < MIN_YEAR || year > MAX_YEAR) {
        return null;
    }

    return formatParts({
        year,
        month,
        day: Math.min(day, daysInMonth(year, month)),
    });
}

/** Local calendar date of `now` - "today" as the user sees it. */
export function localIsoDate(now: Date): string {
    return formatParts({
        year: now.getFullYear(),
        month: now.getMonth() + 1,
        day: now.getDate(),
    });
}

// ---------------------------------------------------------------------
// Recurrence rule (frequency + interval)
// ---------------------------------------------------------------------

export interface RecurrenceRuleInput {
    frequency: string;
    /** CUSTOM only; a preset may repeat its own interval, nothing else. */
    intervalValue?: number | null;
    intervalUnit?: string | null;
}

function isFrequency(value: string): value is RecurrenceFrequency {
    return (RECURRENCE_FREQUENCIES as readonly string[]).includes(value);
}

function isIntervalUnit(value: string): value is RecurrenceIntervalUnit {
    return (RECURRENCE_INTERVAL_UNITS as readonly string[]).includes(value);
}

function unitLabel(unit: RecurrenceIntervalUnit, plural: boolean): string {
    const singular = { DAY: "day", WEEK: "week", MONTH: "month", YEAR: "year" }[unit];

    return plural ? `${singular}s` : singular;
}

/** Why `interval` is invalid, or null. */
export function recurrenceIntervalError(interval: {
    unit: string;
    value: number;
}): string | null {
    if (!isIntervalUnit(interval.unit)) {
        return "Choose an interval unit: days, weeks, months or years.";
    }

    if (!Number.isInteger(interval.value) || interval.value < 1) {
        return "The interval must be a whole number of at least 1.";
    }

    const max = MAX_INTERVAL_VALUE[interval.unit];

    if (interval.value > max) {
        return `The interval can be at most ${max} ${unitLabel(interval.unit, true)}.`;
    }

    return null;
}

/** Why the rule is invalid, or null. */
export function recurrenceRuleError(rule: RecurrenceRuleInput): string | null {
    if (!isFrequency(rule.frequency)) {
        return "Choose a frequency.";
    }

    const hasValue = rule.intervalValue !== undefined && rule.intervalValue !== null;
    const hasUnit = rule.intervalUnit !== undefined && rule.intervalUnit !== null && rule.intervalUnit !== "";

    if (rule.frequency === "CUSTOM") {
        if (!hasValue || !hasUnit) {
            return "A custom frequency needs an interval value and unit.";
        }

        return recurrenceIntervalError({
            unit: rule.intervalUnit as string,
            value: rule.intervalValue as number,
        });
    }

    const preset = PRESET_INTERVALS[rule.frequency];

    if (!hasValue && !hasUnit) {
        return null;
    }

    if (rule.intervalValue !== preset.value || rule.intervalUnit !== preset.unit) {
        return "This frequency has a fixed interval. Choose Custom for a different one.";
    }

    return null;
}

/** The interval of a valid rule; throws (RangeError) on an invalid one. */
export function resolveRecurrenceInterval(rule: RecurrenceRuleInput): RecurrenceInterval {
    const error = recurrenceRuleError(rule);

    if (error) {
        throw new RangeError(error);
    }

    if (rule.frequency === "CUSTOM") {
        return {
            unit: rule.intervalUnit as RecurrenceIntervalUnit,
            value: rule.intervalValue as number,
        };
    }

    return { ...PRESET_INTERVALS[rule.frequency as Exclude<RecurrenceFrequency, "CUSTOM">] };
}

/** "Monthly", "Half-yearly", "Every 45 days", "Every 2 months", "Every week". */
export function describeRecurrence(rule: RecurrenceRuleInput): string {
    switch (rule.frequency) {
        case "MONTHLY":
            return "Monthly";
        case "QUARTERLY":
            return "Quarterly";
        case "HALF_YEARLY":
            return "Half-yearly";
        case "YEARLY":
            return "Yearly";
    }

    if (recurrenceRuleError(rule) !== null) {
        return "Custom";
    }

    const { unit, value } = resolveRecurrenceInterval(rule);

    return value === 1
        ? `Every ${unitLabel(unit, false)}`
        : `Every ${value} ${unitLabel(unit, true)}`;
}

// ---------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------

export interface RecurrenceSchedule {
    /** Due date of occurrence `anchorSequence`; later ones count from it. */
    anchorDate: string;
    /** Sequence number of the anchor occurrence (whole number, from 1). */
    anchorSequence: number;
    interval: RecurrenceInterval;
    /**
     * MONTH / YEAR intervals: the day of month every due date aims for
     * (clamped in shorter months). Null = the anchor date's own day.
     * Must be null for DAY / WEEK intervals.
     */
    anchorDayOfMonth?: number | null;
    /** Inclusive; null = no end. */
    endDate: string | null;
}

export interface ScheduledOccurrence {
    sequence: number;
    dueDate: string;
}

function isMonthBased(interval: RecurrenceInterval): boolean {
    return interval.unit === "MONTH" || interval.unit === "YEAR";
}

/** The day of month a MONTH / YEAR schedule aims for (null for DAY / WEEK). */
export function scheduleDayOfMonth(schedule: RecurrenceSchedule): number | null {
    if (!isMonthBased(schedule.interval)) {
        return null;
    }

    return schedule.anchorDayOfMonth ?? partsOf(schedule.anchorDate).day;
}

/** Why `schedule` is invalid, or null. */
export function recurrenceScheduleError(schedule: RecurrenceSchedule): string | null {
    if (!isIsoDate(schedule.anchorDate)) {
        return "The due date is not a valid date.";
    }

    if (!Number.isInteger(schedule.anchorSequence) || schedule.anchorSequence < 1) {
        return "The occurrence number must be a whole number of at least 1.";
    }

    const intervalError = recurrenceIntervalError(schedule.interval);

    if (intervalError) {
        return intervalError;
    }

    const anchorDay = schedule.anchorDayOfMonth ?? null;

    if (anchorDay !== null) {
        if (!isMonthBased(schedule.interval)) {
            return "A day of month applies only to monthly or yearly intervals.";
        }

        if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
            return "The day of month must be a whole number from 1 to 31.";
        }

        const { year, month, day } = partsOf(schedule.anchorDate);

        if (day !== Math.min(anchorDay, daysInMonth(year, month))) {
            return "The due date does not fall on the schedule's day of month.";
        }
    }

    if (schedule.endDate !== null) {
        if (!isIsoDate(schedule.endDate)) {
            return "The end date is not a valid date.";
        }

        if (schedule.endDate < schedule.anchorDate) {
            return "The end date can't be before the first due date.";
        }
    }

    return null;
}

function assertValidSchedule(schedule: RecurrenceSchedule): void {
    const error = recurrenceScheduleError(schedule);

    if (error) {
        throw new RangeError(error);
    }
}

/** The date `steps` intervals after the anchor (no end-date check). */
function dateAtStep(schedule: RecurrenceSchedule, steps: number): string | null {
    const { unit, value } = schedule.interval;

    switch (unit) {
        case "DAY":
            return addDays(schedule.anchorDate, steps * value);
        case "WEEK":
            return addDays(schedule.anchorDate, steps * value * 7);
        case "MONTH":
            return addMonthsClamped(
                schedule.anchorDate,
                steps * value,
                scheduleDayOfMonth(schedule) ?? undefined
            );
        case "YEAR":
            return addMonthsClamped(
                schedule.anchorDate,
                steps * value * 12,
                scheduleDayOfMonth(schedule) ?? undefined
            );
    }
}

/**
 * Due date of occurrence `sequence`, or null when it falls after the end
 * date (or beyond year 9999). Throws for a sequence before the anchor:
 * those occurrences are recorded, not calculated.
 */
export function occurrenceDueDate(
    schedule: RecurrenceSchedule,
    sequence: number
): string | null {
    assertValidSchedule(schedule);

    if (!Number.isInteger(sequence) || sequence < schedule.anchorSequence) {
        throw new RangeError(
            `Occurrence ${sequence} is before this schedule's first occurrence (${schedule.anchorSequence}).`
        );
    }

    const date = dateAtStep(schedule, sequence - schedule.anchorSequence);

    if (date === null || (schedule.endDate !== null && date > schedule.endDate)) {
        return null;
    }

    return date;
}

/**
 * Smallest step count (from the anchor) whose date is on or after `date`,
 * ignoring the end date; null if none exists before year 9999. Due dates
 * strictly increase with the step, so an arithmetic estimate is
 * corrected by at most a step or two.
 */
function firstStepOnOrAfter(schedule: RecurrenceSchedule, date: string): number | null {
    if (date <= schedule.anchorDate) {
        return 0;
    }

    const { unit, value } = schedule.interval;
    let steps: number;

    if (unit === "DAY" || unit === "WEEK") {
        const stepDays = unit === "DAY" ? value : value * 7;

        steps = Math.ceil(daysBetween(schedule.anchorDate, date) / stepDays);
    } else {
        const stepMonths = unit === "MONTH" ? value : value * 12;
        const from = partsOf(schedule.anchorDate);
        const to = partsOf(date);
        const monthGap = (to.year - from.year) * 12 + (to.month - from.month);

        steps = Math.max(0, Math.floor(monthGap / stepMonths));
    }

    for (;;) {
        const candidate = dateAtStep(schedule, steps);

        if (candidate === null) {
            return null;
        }

        if (candidate >= date) {
            break;
        }

        steps += 1;
    }

    while (steps > 0) {
        const previous = dateAtStep(schedule, steps - 1);

        if (previous === null || previous < date) {
            break;
        }

        steps -= 1;
    }

    return steps;
}

/**
 * The first occurrence due on or after `date` (from `fromSequence`, by
 * default the anchor), or null when the schedule ends first.
 */
export function nextOccurrenceOnOrAfter(
    schedule: RecurrenceSchedule,
    date: string,
    fromSequence: number = schedule.anchorSequence
): ScheduledOccurrence | null {
    assertValidSchedule(schedule);
    partsOf(date);

    const from = Math.max(fromSequence, schedule.anchorSequence);
    const fromDate = occurrenceDueDate(schedule, from);

    if (fromDate === null) {
        return null;
    }

    if (fromDate >= date) {
        return { sequence: from, dueDate: fromDate };
    }

    const steps = firstStepOnOrAfter(schedule, date);

    if (steps === null) {
        return null;
    }

    const sequence = schedule.anchorSequence + steps;
    const dueDate = occurrenceDueDate(schedule, sequence);

    return dueDate === null ? null : { sequence, dueDate };
}

export interface OccurrenceList {
    occurrences: ScheduledOccurrence[];
    /**
     * True when the limit stopped the list early - call again from the
     * sequence after the last one returned.
     */
    truncated: boolean;
}

/**
 * Occurrences from `fromSequence` (default: the anchor) through
 * `throughDate` inclusive, in order, at most `limit`.
 */
export function occurrencesThrough(
    schedule: RecurrenceSchedule,
    options: { throughDate: string; fromSequence?: number; limit?: number }
): OccurrenceList {
    assertValidSchedule(schedule);
    partsOf(options.throughDate);

    const limit = options.limit ?? DEFAULT_MAX_OCCURRENCES;

    if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError("The limit must be a whole number of at least 1.");
    }

    const occurrences: ScheduledOccurrence[] = [];
    let sequence = Math.max(
        options.fromSequence ?? schedule.anchorSequence,
        schedule.anchorSequence
    );

    for (;;) {
        const dueDate = occurrenceDueDate(schedule, sequence);

        if (dueDate === null || dueDate > options.throughDate) {
            return { occurrences, truncated: false };
        }

        if (occurrences.length === limit) {
            return { occurrences, truncated: true };
        }

        occurrences.push({ sequence, dueDate });
        sequence += 1;
    }
}

/**
 * The occurrences a schedule should have recorded on `today`
 * (date-driven, decision Option A): every one due on or before
 * `today + leadDays` (leadDays: the reminder lead time, so a reminder's
 * occurrence exists before its reminder date), then the first one after
 * that - the next due date - unless the schedule has ended. Starts at
 * `fromSequence`: the first sequence not yet recorded.
 *
 * `lastRecordedScheduledDate` is the SCHEDULED (not manually moved) due
 * date of the last recorded occurrence, or null when none is recorded.
 * When it is already beyond the horizon, the next due date exists and
 * nothing is returned. So calling again after the returned occurrences
 * are recorded returns nothing new until the date moves on, and a
 * restart can never create an occurrence twice as long as the caller
 * stores them keyed by (expense, sequence).
 */
export function occurrencesToGenerate(
    schedule: RecurrenceSchedule,
    options: {
        today: string;
        fromSequence: number;
        lastRecordedScheduledDate: string | null;
        leadDays?: number;
        limit?: number;
    }
): OccurrenceList {
    assertValidSchedule(schedule);

    const leadDays = options.leadDays ?? 0;

    if (!Number.isInteger(leadDays) || leadDays < 0) {
        throw new RangeError("Lead days must be a whole number of at least 0.");
    }

    if (options.lastRecordedScheduledDate !== null) {
        partsOf(options.lastRecordedScheduledDate);
    }

    const limit = options.limit ?? DEFAULT_MAX_OCCURRENCES;
    const horizon = addDays(options.today, leadDays) ?? `${MAX_YEAR}-12-31`;

    if (
        options.lastRecordedScheduledDate !== null &&
        options.lastRecordedScheduledDate > horizon
    ) {
        return { occurrences: [], truncated: false };
    }

    const through = occurrencesThrough(schedule, {
        throughDate: horizon,
        fromSequence: options.fromSequence,
        limit,
    });

    if (through.truncated) {
        return through;
    }

    const nextSequence =
        through.occurrences.length > 0
            ? through.occurrences[through.occurrences.length - 1].sequence + 1
            : Math.max(options.fromSequence, schedule.anchorSequence);

    // The next due date after the horizon - only one, and only while none
    // is recorded beyond the horizon yet (checked above).
    const next = occurrenceDueDate(schedule, nextSequence);

    if (next === null) {
        return through;
    }

    if (through.occurrences.length === limit) {
        return { occurrences: through.occurrences, truncated: true };
    }

    return {
        occurrences: [...through.occurrences, { sequence: nextSequence, dueDate: next }],
        truncated: false,
    };
}

/**
 * The schedule that continues from occurrence `fromSequence` on
 * `dueDate` - for "change the next due date for this and later
 * occurrences", a recurrence edit (pass `interval`), or resuming after a
 * pause. Occurrences before `fromSequence` are untouched: they are
 * recorded, with their own dates and amounts.
 *
 * `dayOfMonth` (MONTH / YEAR intervals) defaults to `dueDate`'s day; pass
 * the old schedule's day (scheduleDayOfMonth) to keep a 31st schedule on
 * the 31st when restarting from a clamped date such as 28 Feb.
 */
export function reanchorSchedule(
    schedule: RecurrenceSchedule,
    change: {
        fromSequence: number;
        dueDate: string;
        interval?: RecurrenceInterval;
        dayOfMonth?: number | null;
        endDate?: string | null;
    }
): RecurrenceSchedule {
    if (!Number.isInteger(change.fromSequence) || change.fromSequence < 1) {
        throw new RangeError("The occurrence number must be a whole number of at least 1.");
    }

    const interval = change.interval ?? schedule.interval;
    const monthBased = isMonthBased(interval);
    const dayOfMonth = monthBased ? change.dayOfMonth ?? null : null;

    const next: RecurrenceSchedule = {
        anchorDate: change.dueDate,
        anchorSequence: change.fromSequence,
        interval: { ...interval },
        anchorDayOfMonth:
            dayOfMonth !== null && isIsoDate(change.dueDate) && dayOfMonth === partsOf(change.dueDate).day
                ? null
                : dayOfMonth,
        endDate: change.endDate === undefined ? schedule.endDate : change.endDate,
    };

    assertValidSchedule(next);

    return next;
}

/**
 * Where a paused schedule picks up on `resumeDate`: the first occurrence
 * from `fromSequence` (the first one not recorded) due on or after the
 * resume date ON THE ORIGINAL CADENCE, renumbered to `fromSequence` so
 * sequences stay contiguous - the cycles that fell inside the pause are
 * never generated. Null when the schedule ends before the resume date.
 * The user may pick another date instead (reanchorSchedule).
 */
export function resumeSchedule(
    schedule: RecurrenceSchedule,
    fromSequence: number,
    resumeDate: string
): RecurrenceSchedule | null {
    const next = nextOccurrenceOnOrAfter(schedule, resumeDate, fromSequence);

    if (next === null) {
        return null;
    }

    return reanchorSchedule(schedule, {
        fromSequence,
        dueDate: next.dueDate,
        dayOfMonth: scheduleDayOfMonth(schedule),
    });
}

// ---------------------------------------------------------------------
// Due-date facts for reminders and status
// ---------------------------------------------------------------------

/** Days from `today` until `dueDate`: 0 = due today, negative = overdue. */
export function daysUntilDue(dueDate: string, today: string): number {
    return daysBetween(today, dueDate);
}

/** Why a reminder lead time is invalid, or null. */
export function reminderLeadDaysError(days: number): string | null {
    if (!Number.isInteger(days) || days < 1 || days > MAX_REMINDER_LEAD_DAYS) {
        return `Remind between 1 and ${MAX_REMINDER_LEAD_DAYS} days before the due date.`;
    }

    return null;
}

/** The date a reminder `daysBefore` the due date falls on. */
export function reminderDate(dueDate: string, daysBefore: number): string {
    const error = reminderLeadDaysError(daysBefore);

    if (error) {
        throw new RangeError(error);
    }

    const date = addDays(dueDate, -daysBefore);

    if (date === null) {
        throw new RangeError("The reminder date is out of range.");
    }

    return date;
}
