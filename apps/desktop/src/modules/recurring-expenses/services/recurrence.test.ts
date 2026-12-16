import { describe, expect, it } from "vitest";

import {
    addDays,
    addMonthsClamped,
    daysBetween,
    daysInMonth,
    daysUntilDue,
    describeRecurrence,
    isIsoDate,
    isLeapYear,
    localIsoDate,
    MAX_INTERVAL_VALUE,
    MAX_REMINDER_LEAD_DAYS,
    nextOccurrenceOnOrAfter,
    occurrenceDueDate,
    occurrencesThrough,
    occurrencesToGenerate,
    PRESET_INTERVALS,
    reanchorSchedule,
    recurrenceRuleError,
    recurrenceScheduleError,
    reminderDate,
    reminderLeadDaysError,
    REMINDER_LEAD_DAY_PRESETS,
    resolveRecurrenceInterval,
    resumeSchedule,
    scheduleDayOfMonth,
    type RecurrenceInterval,
    type RecurrenceSchedule,
    type ScheduledOccurrence,
} from "./recurrence";

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function schedule(
    anchorDate: string,
    interval: RecurrenceInterval,
    extra: Partial<RecurrenceSchedule> = {}
): RecurrenceSchedule {
    return {
        anchorDate,
        anchorSequence: 1,
        interval,
        endDate: null,
        ...extra,
    };
}

const MONTHLY = PRESET_INTERVALS.MONTHLY;
const QUARTERLY = PRESET_INTERVALS.QUARTERLY;
const HALF_YEARLY = PRESET_INTERVALS.HALF_YEARLY;
const YEARLY = PRESET_INTERVALS.YEARLY;

/** The first `count` due dates of a schedule, from its anchor. */
function firstDates(s: RecurrenceSchedule, count: number): (string | null)[] {
    return Array.from({ length: count }, (_, index) =>
        occurrenceDueDate(s, s.anchorSequence + index)
    );
}

/** Linear-scan reference for nextOccurrenceOnOrAfter. */
function bruteNext(
    s: RecurrenceSchedule,
    date: string,
    fromSequence = s.anchorSequence
): ScheduledOccurrence | null {
    for (let sequence = fromSequence; ; sequence += 1) {
        const dueDate = occurrenceDueDate(s, sequence);

        if (dueDate === null) {
            return null;
        }

        if (dueDate >= date) {
            return { sequence, dueDate };
        }
    }
}

/** Every date from `from` through `to`, inclusive. */
function eachDay(from: string, to: string): string[] {
    const days: string[] = [];

    for (let day: string | null = from; day !== null && day <= to; day = addDays(day, 1)) {
        days.push(day);
    }

    return days;
}

/**
 * Simulates the app's generation pass on each day from `from` to `to`:
 * calls occurrencesToGenerate (looping through truncation) and "records"
 * what it returns, keyed by sequence exactly as the occurrence table's
 * UNIQUE(expense, sequence) would. Returns the recorded occurrences and
 * whether any pass ever returned an already-recorded sequence.
 */
function simulateDailyGeneration(
    s: RecurrenceSchedule,
    from: string,
    to: string,
    options: { leadDays?: number; limit?: number; passesPerDay?: number } = {}
) {
    const recorded = new Map<number, string>();
    let duplicates = 0;

    for (const today of eachDay(from, to)) {
        for (let pass = 0; pass < (options.passesPerDay ?? 1); pass += 1) {
            for (;;) {
                const lastSequence = recorded.size === 0 ? null : Math.max(...recorded.keys());
                const result = occurrencesToGenerate(s, {
                    today,
                    fromSequence: lastSequence === null ? s.anchorSequence : lastSequence + 1,
                    lastRecordedScheduledDate:
                        lastSequence === null ? null : recorded.get(lastSequence) ?? null,
                    leadDays: options.leadDays,
                    limit: options.limit,
                });

                for (const occurrence of result.occurrences) {
                    if (recorded.has(occurrence.sequence)) {
                        duplicates += 1;
                    }

                    recorded.set(occurrence.sequence, occurrence.dueDate);
                }

                if (!result.truncated) {
                    break;
                }
            }
        }
    }

    return {
        recorded: [...recorded.entries()]
            .sort(([a], [b]) => a - b)
            .map(([sequence, dueDate]) => ({ sequence, dueDate })),
        duplicates,
    };
}

// ---------------------------------------------------------------------
// Calendar primitives
// ---------------------------------------------------------------------

describe("calendar dates", () => {
    it("accepts only real calendar dates in YYYY-MM-DD form", () => {
        expect(isIsoDate("2027-01-15")).toBe(true);
        expect(isIsoDate("2028-02-29")).toBe(true);
        expect(isIsoDate("2000-02-29")).toBe(true);

        expect(isIsoDate("2027-02-29")).toBe(false);
        expect(isIsoDate("1900-02-29")).toBe(false);
        expect(isIsoDate("2027-04-31")).toBe(false);
        expect(isIsoDate("2027-13-01")).toBe(false);
        expect(isIsoDate("2027-00-10")).toBe(false);
        expect(isIsoDate("2027-01-00")).toBe(false);
        expect(isIsoDate("2027-1-5")).toBe(false);
        expect(isIsoDate("2027-01-15T00:00:00")).toBe(false);
        expect(isIsoDate("15/01/2027")).toBe(false);
        expect(isIsoDate("0999-01-01")).toBe(false);
        expect(isIsoDate("")).toBe(false);
        expect(isIsoDate(null)).toBe(false);
        expect(isIsoDate(20270115)).toBe(false);
    });

    it("knows leap years and month lengths", () => {
        expect([2024, 2028, 2000, 2400].map(isLeapYear)).toEqual([true, true, true, true]);
        expect([2026, 2027, 1900, 2100].map(isLeapYear)).toEqual([false, false, false, false]);

        expect(
            Array.from({ length: 12 }, (_, index) => daysInMonth(2027, index + 1))
        ).toEqual([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
        expect(daysInMonth(2028, 2)).toBe(29);
    });

    it("adds days across month, year and leap-day boundaries", () => {
        expect(addDays("2027-01-31", 1)).toBe("2027-02-01");
        expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
        expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
        expect(addDays("2028-02-29", 1)).toBe("2028-03-01");
        expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
        expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
        expect(addDays("2027-01-01", 365)).toBe("2028-01-01");
        expect(addDays("2028-01-01", 366)).toBe("2029-01-01");
        // Daylight-saving dates elsewhere in the world never shift a day.
        expect(addDays("2027-03-28", 1)).toBe("2027-03-29");
        expect(addDays("2027-10-31", 1)).toBe("2027-11-01");
        expect(addDays("9999-12-31", 1)).toBeNull();
        expect(() => addDays("2027-01-01", 1.5)).toThrow(RangeError);
        expect(() => addDays("2027-02-30", 1)).toThrow(RangeError);
    });

    it("counts days between dates (signed)", () => {
        expect(daysBetween("2027-01-15", "2027-01-15")).toBe(0);
        expect(daysBetween("2027-01-15", "2027-01-20")).toBe(5);
        expect(daysBetween("2027-01-20", "2027-01-15")).toBe(-5);
        expect(daysBetween("2027-02-01", "2027-03-01")).toBe(28);
        expect(daysBetween("2028-02-01", "2028-03-01")).toBe(29);
        expect(daysBetween("2026-12-31", "2027-01-01")).toBe(1);
    });

    it("adds calendar months, clamping to the target month's last day", () => {
        expect(addMonthsClamped("2027-01-31", 1)).toBe("2027-02-28");
        expect(addMonthsClamped("2028-01-31", 1)).toBe("2028-02-29");
        expect(addMonthsClamped("2027-03-31", 1)).toBe("2027-04-30");
        expect(addMonthsClamped("2027-01-30", 1)).toBe("2027-02-28");
        expect(addMonthsClamped("2027-01-29", 1)).toBe("2027-02-28");
        expect(addMonthsClamped("2028-01-29", 1)).toBe("2028-02-29");
        expect(addMonthsClamped("2027-12-15", 1)).toBe("2028-01-15");
        expect(addMonthsClamped("2027-11-30", 3)).toBe("2028-02-29");
        expect(addMonthsClamped("2027-03-31", -1)).toBe("2027-02-28");
        expect(addMonthsClamped("2027-01-15", -1)).toBe("2026-12-15");
        expect(addMonthsClamped("2027-01-15", -13)).toBe("2025-12-15");
        expect(addMonthsClamped("2027-01-31", 24)).toBe("2029-01-31");
        // An explicit day of month beats the date's own day.
        expect(addMonthsClamped("2027-02-28", 1, 31)).toBe("2027-03-31");
        expect(addMonthsClamped("2027-02-28", 2, 31)).toBe("2027-04-30");
        expect(addMonthsClamped("9999-12-01", 1)).toBeNull();
        expect(() => addMonthsClamped("2027-01-01", 1, 32)).toThrow(RangeError);
        expect(() => addMonthsClamped("2027-01-01", 0.5)).toThrow(RangeError);
    });

    it("reads today's local calendar date", () => {
        expect(localIsoDate(new Date(2027, 0, 5, 23, 59, 59))).toBe("2027-01-05");
        expect(localIsoDate(new Date(2027, 0, 5, 0, 0, 0))).toBe("2027-01-05");
        expect(localIsoDate(new Date(2028, 1, 29, 12))).toBe("2028-02-29");
    });
});

// ---------------------------------------------------------------------
// Recurrence rules
// ---------------------------------------------------------------------

describe("recurrence rules", () => {
    it("resolves the fixed interval of every preset frequency", () => {
        expect(resolveRecurrenceInterval({ frequency: "MONTHLY" })).toEqual({ unit: "MONTH", value: 1 });
        expect(resolveRecurrenceInterval({ frequency: "QUARTERLY" })).toEqual({ unit: "MONTH", value: 3 });
        expect(resolveRecurrenceInterval({ frequency: "HALF_YEARLY" })).toEqual({ unit: "MONTH", value: 6 });
        expect(resolveRecurrenceInterval({ frequency: "YEARLY" })).toEqual({ unit: "YEAR", value: 1 });
    });

    it("accepts a preset that repeats its own interval, refuses any other", () => {
        expect(recurrenceRuleError({ frequency: "QUARTERLY", intervalValue: 3, intervalUnit: "MONTH" })).toBeNull();
        expect(recurrenceRuleError({ frequency: "MONTHLY", intervalValue: null, intervalUnit: null })).toBeNull();
        expect(recurrenceRuleError({ frequency: "QUARTERLY", intervalValue: 4, intervalUnit: "MONTH" })).toMatch(/fixed interval/);
        expect(recurrenceRuleError({ frequency: "YEARLY", intervalValue: 12, intervalUnit: "MONTH" })).toMatch(/fixed interval/);
        expect(recurrenceRuleError({ frequency: "MONTHLY", intervalValue: 1 })).toMatch(/fixed interval/);
    });

    it("resolves custom intervals", () => {
        expect(resolveRecurrenceInterval({ frequency: "CUSTOM", intervalValue: 45, intervalUnit: "DAY" })).toEqual({ unit: "DAY", value: 45 });
        expect(resolveRecurrenceInterval({ frequency: "CUSTOM", intervalValue: 2, intervalUnit: "WEEK" })).toEqual({ unit: "WEEK", value: 2 });
        expect(resolveRecurrenceInterval({ frequency: "CUSTOM", intervalValue: 18, intervalUnit: "MONTH" })).toEqual({ unit: "MONTH", value: 18 });
        expect(resolveRecurrenceInterval({ frequency: "CUSTOM", intervalValue: 3, intervalUnit: "YEAR" })).toEqual({ unit: "YEAR", value: 3 });
    });

    it("refuses invalid custom intervals and frequencies", () => {
        expect(recurrenceRuleError({ frequency: "CUSTOM" })).toMatch(/needs an interval/);
        expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: 2 })).toMatch(/needs an interval/);
        expect(recurrenceRuleError({ frequency: "CUSTOM", intervalUnit: "DAY" })).toMatch(/needs an interval/);
        expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: 0, intervalUnit: "DAY" })).toMatch(/at least 1/);
        expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: -3, intervalUnit: "DAY" })).toMatch(/at least 1/);
        expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: 1.5, intervalUnit: "MONTH" })).toMatch(/whole number/);
        expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: Number.NaN, intervalUnit: "MONTH" })).toMatch(/whole number/);
        expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: 2, intervalUnit: "FORTNIGHT" })).toMatch(/interval unit/);
        expect(recurrenceRuleError({ frequency: "WEEKLY" })).toMatch(/frequency/);
        expect(recurrenceRuleError({ frequency: "" })).toMatch(/frequency/);
        expect(() => resolveRecurrenceInterval({ frequency: "CUSTOM", intervalValue: 0, intervalUnit: "DAY" })).toThrow(RangeError);
    });

    it("caps each unit at about 50 years", () => {
        for (const unit of ["DAY", "WEEK", "MONTH", "YEAR"] as const) {
            const max = MAX_INTERVAL_VALUE[unit];

            expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: max, intervalUnit: unit })).toBeNull();
            expect(recurrenceRuleError({ frequency: "CUSTOM", intervalValue: max + 1, intervalUnit: unit })).toMatch(/at most/);
        }
    });

    it("describes a recurrence in words", () => {
        expect(describeRecurrence({ frequency: "MONTHLY" })).toBe("Monthly");
        expect(describeRecurrence({ frequency: "QUARTERLY" })).toBe("Quarterly");
        expect(describeRecurrence({ frequency: "HALF_YEARLY" })).toBe("Half-yearly");
        expect(describeRecurrence({ frequency: "YEARLY" })).toBe("Yearly");
        expect(describeRecurrence({ frequency: "CUSTOM", intervalValue: 45, intervalUnit: "DAY" })).toBe("Every 45 days");
        expect(describeRecurrence({ frequency: "CUSTOM", intervalValue: 2, intervalUnit: "MONTH" })).toBe("Every 2 months");
        expect(describeRecurrence({ frequency: "CUSTOM", intervalValue: 18, intervalUnit: "MONTH" })).toBe("Every 18 months");
        expect(describeRecurrence({ frequency: "CUSTOM", intervalValue: 3, intervalUnit: "YEAR" })).toBe("Every 3 years");
        expect(describeRecurrence({ frequency: "CUSTOM", intervalValue: 1, intervalUnit: "WEEK" })).toBe("Every week");
        expect(describeRecurrence({ frequency: "CUSTOM", intervalValue: 0, intervalUnit: "WEEK" })).toBe("Custom");
    });
});

// ---------------------------------------------------------------------
// Due dates
// ---------------------------------------------------------------------

describe("due dates - month ends, February and leap years", () => {
    it("keeps a 31st monthly schedule on the month's last day, never drifting", () => {
        expect(firstDates(schedule("2027-01-31", MONTHLY), 14)).toEqual([
            "2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30",
            "2027-05-31", "2027-06-30", "2027-07-31", "2027-08-31",
            "2027-09-30", "2027-10-31", "2027-11-30", "2027-12-31",
            "2028-01-31", "2028-02-29",
        ]);
    });

    it("keeps a 30th monthly schedule on the 30th except in February", () => {
        expect(firstDates(schedule("2027-01-30", MONTHLY), 4)).toEqual([
            "2027-01-30", "2027-02-28", "2027-03-30", "2027-04-30",
        ]);
    });

    it("keeps a 29th monthly schedule on 29 Feb in leap years only", () => {
        expect(firstDates(schedule("2027-12-29", MONTHLY), 4)).toEqual([
            "2027-12-29", "2028-01-29", "2028-02-29", "2028-03-29",
        ]);
        expect(firstDates(schedule("2026-12-29", MONTHLY), 4)).toEqual([
            "2026-12-29", "2027-01-29", "2027-02-28", "2027-03-29",
        ]);
    });

    it("differs from chaining month to month (the drift this avoids)", () => {
        // Chained: 31 Jan -> 28 Feb -> 28 Mar. Anchored: 31 Mar.
        let chained = "2027-01-31";

        for (let step = 0; step < 2; step += 1) {
            chained = addMonthsClamped(chained, 1) as string;
        }

        expect(chained).toBe("2027-03-28");
        expect(occurrenceDueDate(schedule("2027-01-31", MONTHLY), 3)).toBe("2027-03-31");
    });

    it("handles quarterly month ends and year boundaries", () => {
        expect(firstDates(schedule("2026-11-30", QUARTERLY), 6)).toEqual([
            "2026-11-30", "2027-02-28", "2027-05-30", "2027-08-30",
            "2027-11-30", "2028-02-29",
        ]);
    });

    it("handles half-yearly month ends", () => {
        expect(firstDates(schedule("2026-08-31", HALF_YEARLY), 5)).toEqual([
            "2026-08-31", "2027-02-28", "2027-08-31", "2028-02-29", "2028-08-31",
        ]);
    });

    it("moves a 29 Feb yearly date to 28 Feb in common years and back in leap years", () => {
        expect(firstDates(schedule("2028-02-29", YEARLY), 5)).toEqual([
            "2028-02-29", "2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29",
        ]);
    });

    it("handles a yearly schedule across year boundaries", () => {
        expect(firstDates(schedule("2027-01-15", YEARLY), 3)).toEqual([
            "2027-01-15", "2028-01-15", "2029-01-15",
        ]);
        expect(firstDates(schedule("2026-12-31", YEARLY), 3)).toEqual([
            "2026-12-31", "2027-12-31", "2028-12-31",
        ]);
    });
});

describe("due dates - custom intervals", () => {
    it("every 45 days counts real calendar days", () => {
        expect(firstDates(schedule("2026-12-20", { unit: "DAY", value: 45 }), 4)).toEqual([
            "2026-12-20", "2027-02-03", "2027-03-20", "2027-05-04",
        ]);
    });

    it("daily crosses the leap day", () => {
        expect(firstDates(schedule("2028-02-27", { unit: "DAY", value: 1 }), 4)).toEqual([
            "2028-02-27", "2028-02-28", "2028-02-29", "2028-03-01",
        ]);
    });

    it("every 2 weeks steps 14 days, across the year end", () => {
        expect(firstDates(schedule("2026-12-18", { unit: "WEEK", value: 2 }), 4)).toEqual([
            "2026-12-18", "2027-01-01", "2027-01-15", "2027-01-29",
        ]);
    });

    it("every 2 months", () => {
        expect(firstDates(schedule("2026-12-31", { unit: "MONTH", value: 2 }), 4)).toEqual([
            "2026-12-31", "2027-02-28", "2027-04-30", "2027-06-30",
        ]);
    });

    it("every 18 months", () => {
        expect(firstDates(schedule("2027-01-31", { unit: "MONTH", value: 18 }), 3)).toEqual([
            "2027-01-31", "2028-07-31", "2030-01-31",
        ]);
        expect(firstDates(schedule("2026-08-31", { unit: "MONTH", value: 18 }), 3)).toEqual([
            "2026-08-31", "2028-02-29", "2029-08-31",
        ]);
    });

    it("every 3 years from a leap day", () => {
        expect(firstDates(schedule("2028-02-29", { unit: "YEAR", value: 3 }), 5)).toEqual([
            "2028-02-29", "2031-02-28", "2034-02-28", "2037-02-28", "2040-02-29",
        ]);
    });

    it("due dates strictly increase for every unit and many anchors", () => {
        const anchors = ["2027-01-28", "2027-01-29", "2027-01-30", "2027-01-31", "2028-02-29", "2026-12-31"];
        const intervals: RecurrenceInterval[] = [
            { unit: "DAY", value: 1 }, { unit: "DAY", value: 45 }, { unit: "WEEK", value: 3 },
            MONTHLY, QUARTERLY, HALF_YEARLY, YEARLY,
            { unit: "MONTH", value: 7 }, { unit: "MONTH", value: 18 }, { unit: "YEAR", value: 4 },
        ];

        for (const anchor of anchors) {
            for (const interval of intervals) {
                const dates = firstDates(schedule(anchor, interval), 60) as string[];

                for (let index = 1; index < dates.length; index += 1) {
                    expect(dates[index] > dates[index - 1]).toBe(true);
                    expect(isIsoDate(dates[index])).toBe(true);
                }
            }
        }
    });
});

describe("due dates - end date and sequence numbering", () => {
    it("treats the end date as inclusive and generates nothing after it", () => {
        const s = schedule("2027-01-15", MONTHLY, { endDate: "2027-04-15" });

        expect(firstDates(s, 6)).toEqual([
            "2027-01-15", "2027-02-15", "2027-03-15", "2027-04-15", null, null,
        ]);
    });

    it("stops before an end date that falls between due dates", () => {
        const s = schedule("2027-01-31", MONTHLY, { endDate: "2027-04-29" });

        expect(occurrencesThrough(s, { throughDate: "2030-01-01" }).occurrences.map(o => o.dueDate)).toEqual([
            "2027-01-31", "2027-02-28", "2027-03-31",
        ]);
    });

    it("allows an end date equal to the first due date (a single occurrence)", () => {
        const s = schedule("2027-01-15", YEARLY, { endDate: "2027-01-15" });

        expect(firstDates(s, 2)).toEqual(["2027-01-15", null]);
    });

    it("refuses an end date before the first due date", () => {
        expect(recurrenceScheduleError(schedule("2027-01-15", MONTHLY, { endDate: "2027-01-14" }))).toMatch(/end date/);
        expect(() => occurrenceDueDate(schedule("2027-01-15", MONTHLY, { endDate: "2027-01-14" }), 1)).toThrow(RangeError);
    });

    it("numbers occurrences from the anchor's sequence and refuses earlier ones", () => {
        const s = schedule("2027-04-15", MONTHLY, { anchorSequence: 4 });

        expect(occurrenceDueDate(s, 4)).toBe("2027-04-15");
        expect(occurrenceDueDate(s, 5)).toBe("2027-05-15");
        expect(() => occurrenceDueDate(s, 3)).toThrow(/before this schedule's first occurrence/);
        expect(() => occurrenceDueDate(s, 4.5)).toThrow(RangeError);
    });

    it("validates every schedule field", () => {
        expect(recurrenceScheduleError(schedule("2027-01-15", MONTHLY))).toBeNull();
        expect(recurrenceScheduleError(schedule("2027-02-30", MONTHLY))).toMatch(/due date/);
        expect(recurrenceScheduleError(schedule("2027-01-15", MONTHLY, { anchorSequence: 0 }))).toMatch(/at least 1/);
        expect(recurrenceScheduleError(schedule("2027-01-15", { unit: "DAY", value: 0 }))).toMatch(/at least 1/);
        expect(recurrenceScheduleError(schedule("2027-01-15", MONTHLY, { endDate: "2027-13-01" }))).toMatch(/end date/);
    });
});

describe("due dates - day of month kept apart from the anchor date", () => {
    it("returns to the 31st after an anchor on a clamped date", () => {
        const s = schedule("2027-02-28", MONTHLY, { anchorDayOfMonth: 31 });

        expect(firstDates(s, 4)).toEqual(["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
        expect(scheduleDayOfMonth(s)).toBe(31);
    });

    it("returns to 29 Feb in a leap year for a yearly anchor kept on the 29th", () => {
        const s = schedule("2029-02-28", YEARLY, { anchorDayOfMonth: 29 });

        expect(firstDates(s, 4)).toEqual(["2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]);
    });

    it("defaults to the anchor date's own day", () => {
        expect(scheduleDayOfMonth(schedule("2027-01-17", MONTHLY))).toBe(17);
        expect(scheduleDayOfMonth(schedule("2027-01-17", { unit: "WEEK", value: 1 }))).toBeNull();
    });

    it("refuses a day of month that doesn't match the anchor date or the unit", () => {
        expect(recurrenceScheduleError(schedule("2027-03-28", MONTHLY, { anchorDayOfMonth: 31 }))).toMatch(/day of month/);
        expect(recurrenceScheduleError(schedule("2027-02-28", { unit: "DAY", value: 10 }, { anchorDayOfMonth: 31 }))).toMatch(/monthly or yearly/);
        expect(recurrenceScheduleError(schedule("2027-02-28", MONTHLY, { anchorDayOfMonth: 32 }))).toMatch(/1 to 31/);
    });
});

// ---------------------------------------------------------------------
// Searching and listing
// ---------------------------------------------------------------------

describe("nextOccurrenceOnOrAfter", () => {
    it("finds the anchor, an exact due date, a date between, and nothing after the end", () => {
        const s = schedule("2027-01-31", MONTHLY, { endDate: "2027-12-31" });

        expect(nextOccurrenceOnOrAfter(s, "2026-06-01")).toEqual({ sequence: 1, dueDate: "2027-01-31" });
        expect(nextOccurrenceOnOrAfter(s, "2027-02-28")).toEqual({ sequence: 2, dueDate: "2027-02-28" });
        expect(nextOccurrenceOnOrAfter(s, "2027-03-01")).toEqual({ sequence: 3, dueDate: "2027-03-31" });
        expect(nextOccurrenceOnOrAfter(s, "2027-12-31")).toEqual({ sequence: 12, dueDate: "2027-12-31" });
        expect(nextOccurrenceOnOrAfter(s, "2028-01-01")).toBeNull();
    });

    it("never returns a sequence before `fromSequence`", () => {
        const s = schedule("2027-01-15", MONTHLY);

        expect(nextOccurrenceOnOrAfter(s, "2027-01-01", 3)).toEqual({ sequence: 3, dueDate: "2027-03-15" });
    });

    it("jumps far ahead correctly (no linear walk needed)", () => {
        const s = schedule("2000-01-31", MONTHLY);

        expect(nextOccurrenceOnOrAfter(s, "2027-02-01")).toEqual({ sequence: 326, dueDate: "2027-02-28" });

        const daily = schedule("1990-01-01", { unit: "DAY", value: 1 });

        expect(nextOccurrenceOnOrAfter(daily, "2027-01-01")).toEqual({
            sequence: daysBetween("1990-01-01", "2027-01-01") + 1,
            dueDate: "2027-01-01",
        });
    });

    it("matches a linear scan for every day across leap years and many schedules", () => {
        const schedules = [
            schedule("2027-01-31", MONTHLY),
            schedule("2027-01-29", MONTHLY, { anchorSequence: 5 }),
            schedule("2026-11-30", QUARTERLY),
            schedule("2026-08-31", HALF_YEARLY),
            schedule("2028-02-29", YEARLY),
            schedule("2027-02-28", MONTHLY, { anchorDayOfMonth: 31 }),
            schedule("2026-12-20", { unit: "DAY", value: 45 }),
            schedule("2026-12-18", { unit: "WEEK", value: 2 }),
            schedule("2027-01-31", { unit: "MONTH", value: 18 }),
            schedule("2028-02-29", { unit: "YEAR", value: 3 }, { endDate: "2035-01-01" }),
        ];

        for (const s of schedules) {
            for (const day of eachDay("2026-10-01", "2029-03-31")) {
                expect(nextOccurrenceOnOrAfter(s, day)).toEqual(bruteNext(s, day));
            }
        }
    });
});

describe("occurrencesThrough", () => {
    it("lists every occurrence through a date, inclusive", () => {
        const s = schedule("2027-01-15", MONTHLY);

        expect(occurrencesThrough(s, { throughDate: "2027-04-15" })).toEqual({
            occurrences: [
                { sequence: 1, dueDate: "2027-01-15" },
                { sequence: 2, dueDate: "2027-02-15" },
                { sequence: 3, dueDate: "2027-03-15" },
                { sequence: 4, dueDate: "2027-04-15" },
            ],
            truncated: false,
        });
    });

    it("returns nothing when the first due date is later", () => {
        expect(occurrencesThrough(schedule("2027-01-15", MONTHLY), { throughDate: "2027-01-14" })).toEqual({
            occurrences: [],
            truncated: false,
        });
    });

    it("stops at the limit and says so", () => {
        const s = schedule("2027-01-01", { unit: "DAY", value: 1 });
        const first = occurrencesThrough(s, { throughDate: "2027-12-31", limit: 10 });

        expect(first.occurrences).toHaveLength(10);
        expect(first.truncated).toBe(true);

        const second = occurrencesThrough(s, { throughDate: "2027-12-31", limit: 10, fromSequence: 11 });

        expect(second.occurrences[0]).toEqual({ sequence: 11, dueDate: "2027-01-11" });
    });

    it("is not truncated when the list ends exactly at the limit", () => {
        const s = schedule("2027-01-15", MONTHLY);

        expect(occurrencesThrough(s, { throughDate: "2027-03-15", limit: 3 }).truncated).toBe(false);
        expect(() => occurrencesThrough(s, { throughDate: "2027-03-15", limit: 0 })).toThrow(RangeError);
    });
});

// ---------------------------------------------------------------------
// Generation (decision Option A: by scheduled date)
// ---------------------------------------------------------------------

describe("occurrencesToGenerate", () => {
    it("creates the first occurrence as the next due date before it is due", () => {
        const s = schedule("2027-01-15", YEARLY);

        expect(occurrencesToGenerate(s, {
            today: "2026-12-15",
            fromSequence: 1,
            lastRecordedScheduledDate: null,
        })).toEqual({ occurrences: [{ sequence: 1, dueDate: "2027-01-15" }], truncated: false });
    });

    it("creates nothing more once the next due date is recorded", () => {
        const s = schedule("2027-01-15", YEARLY);

        expect(occurrencesToGenerate(s, {
            today: "2026-12-15",
            fromSequence: 2,
            lastRecordedScheduledDate: "2027-01-15",
        })).toEqual({ occurrences: [], truncated: false });
    });

    it("adds the following cycle once a due date is reached, paid or not", () => {
        const s = schedule("2027-01-15", YEARLY);

        expect(occurrencesToGenerate(s, {
            today: "2027-01-15",
            fromSequence: 2,
            lastRecordedScheduledDate: "2027-01-15",
        }).occurrences).toEqual([{ sequence: 2, dueDate: "2028-01-15" }]);
    });

    it("keeps every missed cycle individually after the app was closed for months", () => {
        const s = schedule("2027-01-10", MONTHLY);

        expect(occurrencesToGenerate(s, {
            today: "2027-04-20",
            fromSequence: 1,
            lastRecordedScheduledDate: null,
        }).occurrences).toEqual([
            { sequence: 1, dueDate: "2027-01-10" },
            { sequence: 2, dueDate: "2027-02-10" },
            { sequence: 3, dueDate: "2027-03-10" },
            { sequence: 4, dueDate: "2027-04-10" },
            { sequence: 5, dueDate: "2027-05-10" },
        ]);
    });

    it("creates an occurrence early enough for its reminder (lead days)", () => {
        const s = schedule("2027-01-15", YEARLY);

        // 30-day reminder: on 20 Dec the 15 Jan cycle is inside the horizon,
        // so the following one (2028) is the next due date.
        expect(occurrencesToGenerate(s, {
            today: "2026-12-20",
            fromSequence: 1,
            lastRecordedScheduledDate: null,
            leadDays: 30,
        }).occurrences).toEqual([
            { sequence: 1, dueDate: "2027-01-15" },
            { sequence: 2, dueDate: "2028-01-15" },
        ]);
    });

    it("never goes past the end date, and returns nothing once the schedule has ended", () => {
        const s = schedule("2027-01-15", MONTHLY, { endDate: "2027-03-15" });

        expect(occurrencesToGenerate(s, {
            today: "2027-02-20",
            fromSequence: 1,
            lastRecordedScheduledDate: null,
        }).occurrences.map(o => o.dueDate)).toEqual(["2027-01-15", "2027-02-15", "2027-03-15"]);

        expect(occurrencesToGenerate(s, {
            today: "2027-06-01",
            fromSequence: 4,
            lastRecordedScheduledDate: "2027-03-15",
        })).toEqual({ occurrences: [], truncated: false });
    });

    it("refuses invalid lead days and dates", () => {
        const s = schedule("2027-01-15", MONTHLY);

        expect(() => occurrencesToGenerate(s, { today: "2027-01-01", fromSequence: 1, lastRecordedScheduledDate: null, leadDays: -1 })).toThrow(RangeError);
        expect(() => occurrencesToGenerate(s, { today: "2027-02-30", fromSequence: 1, lastRecordedScheduledDate: null })).toThrow(RangeError);
        expect(() => occurrencesToGenerate(s, { today: "2027-01-01", fromSequence: 1, lastRecordedScheduledDate: "bad" })).toThrow(RangeError);
    });

    it("never duplicates and keeps sequences contiguous over two years of restarts", () => {
        const cases: [RecurrenceSchedule, number][] = [
            [schedule("2027-01-31", MONTHLY), 0],
            [schedule("2027-01-31", MONTHLY), 7],
            [schedule("2028-02-29", YEARLY), 30],
            [schedule("2026-12-20", { unit: "DAY", value: 45 }), 3],
            [schedule("2027-01-15", QUARTERLY, { endDate: "2028-01-14" }), 15],
        ];

        for (const [s, leadDays] of cases) {
            const { recorded, duplicates } = simulateDailyGeneration(s, "2026-12-01", "2028-12-31", {
                leadDays,
                passesPerDay: 3,
            });

            expect(duplicates).toBe(0);
            recorded.forEach((occurrence, index) => {
                expect(occurrence.sequence).toBe(s.anchorSequence + index);
                expect(occurrence.dueDate).toBe(occurrenceDueDate(s, occurrence.sequence));
            });

            // Exactly: everything due by the last day's horizon, plus one more (unless ended).
            const horizon = addDays("2028-12-31", leadDays) as string;
            const expected = occurrencesThrough(s, { throughDate: horizon, limit: 10_000 }).occurrences;
            const after = nextOccurrenceOnOrAfter(s, addDays(horizon, 1) as string);

            expect(recorded).toEqual(after ? [...expected, after] : expected);
        }
    });

    it("catches up a long gap in limited batches with the same result", () => {
        const s = schedule("2026-01-01", { unit: "DAY", value: 1 });

        const batched = simulateDailyGeneration(s, "2027-12-31", "2027-12-31", { limit: 25 });
        const whole = simulateDailyGeneration(s, "2027-12-31", "2027-12-31", { limit: 10_000 });

        expect(batched.duplicates).toBe(0);
        expect(batched.recorded).toEqual(whole.recorded);
        expect(whole.recorded[whole.recorded.length - 1]).toEqual({ sequence: 731, dueDate: "2028-01-01" });
    });
});

// ---------------------------------------------------------------------
// Re-anchoring: manual next-due-date changes, recurrence edits, resume
// ---------------------------------------------------------------------

describe("reanchorSchedule", () => {
    it("moves this and later occurrences without recalculating earlier ones", () => {
        const original = schedule("2027-01-10", MONTHLY);
        const moved = reanchorSchedule(original, { fromSequence: 4, dueDate: "2027-04-20" });

        expect(moved).toEqual({
            anchorDate: "2027-04-20",
            anchorSequence: 4,
            interval: MONTHLY,
            anchorDayOfMonth: null,
            endDate: null,
        });
        expect(firstDates(moved, 3)).toEqual(["2027-04-20", "2027-05-20", "2027-06-20"]);
        // Sequences 1-3 are recorded rows, never recomputed from the new schedule.
        expect(() => occurrenceDueDate(moved, 3)).toThrow(RangeError);
        // The original schedule object is unchanged.
        expect(original.anchorDate).toBe("2027-01-10");
    });

    it("changes the interval going forward", () => {
        const moved = reanchorSchedule(schedule("2027-01-10", MONTHLY), {
            fromSequence: 3,
            dueDate: "2027-03-10",
            interval: QUARTERLY,
        });

        expect(firstDates(moved, 3)).toEqual(["2027-03-10", "2027-06-10", "2027-09-10"]);
    });

    it("drops a kept day of month when switching to a day or week interval", () => {
        const moved = reanchorSchedule(schedule("2027-02-28", MONTHLY, { anchorDayOfMonth: 31 }), {
            fromSequence: 2,
            dueDate: "2027-03-31",
            interval: { unit: "DAY", value: 30 },
            dayOfMonth: 31,
        });

        expect(moved.anchorDayOfMonth).toBeNull();
        expect(firstDates(moved, 2)).toEqual(["2027-03-31", "2027-04-30"]);
    });

    it("keeps or replaces the end date", () => {
        const s = schedule("2027-01-10", MONTHLY, { endDate: "2027-12-31" });

        expect(reanchorSchedule(s, { fromSequence: 2, dueDate: "2027-02-15" }).endDate).toBe("2027-12-31");
        expect(reanchorSchedule(s, { fromSequence: 2, dueDate: "2027-02-15", endDate: null }).endDate).toBeNull();
        expect(() => reanchorSchedule(s, { fromSequence: 2, dueDate: "2028-01-15" })).toThrow(/end date/);
    });

    it("refuses invalid changes", () => {
        const s = schedule("2027-01-10", MONTHLY);

        expect(() => reanchorSchedule(s, { fromSequence: 0, dueDate: "2027-02-10" })).toThrow(RangeError);
        expect(() => reanchorSchedule(s, { fromSequence: 2, dueDate: "2027-02-30" })).toThrow(RangeError);
        expect(() => reanchorSchedule(s, { fromSequence: 2, dueDate: "2027-02-10", interval: { unit: "DAY", value: 0 } })).toThrow(RangeError);
    });
});

describe("resumeSchedule", () => {
    it("resumes on the original cadence and renumbers contiguously", () => {
        // 31st monthly; Jan and Feb recorded; paused; resumed 10 May.
        const s = schedule("2027-01-31", MONTHLY);
        const resumed = resumeSchedule(s, 3, "2027-05-10") as RecurrenceSchedule;

        expect(resumed.anchorSequence).toBe(3);
        expect(firstDates(resumed, 4)).toEqual(["2027-05-31", "2027-06-30", "2027-07-31", "2027-08-31"]);
    });

    it("keeps a 31st schedule on the 31st when it resumes on a clamped February date", () => {
        const s = schedule("2027-01-31", MONTHLY);
        const resumed = resumeSchedule(s, 2, "2027-02-01") as RecurrenceSchedule;

        expect(resumed.anchorDayOfMonth).toBe(31);
        expect(firstDates(resumed, 3)).toEqual(["2027-02-28", "2027-03-31", "2027-04-30"]);
    });

    it("resumes a re-anchored 29 Feb yearly schedule back on 29 Feb in leap years", () => {
        const s = schedule("2028-02-29", YEARLY);
        const resumed = resumeSchedule(s, 2, "2028-06-01") as RecurrenceSchedule;

        expect(firstDates(resumed, 4)).toEqual(["2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]);
    });

    it("resumes on the next unrecorded occurrence when it is still ahead", () => {
        const resumed = resumeSchedule(schedule("2027-01-15", MONTHLY), 3, "2027-02-20") as RecurrenceSchedule;

        expect(firstDates(resumed, 1)).toEqual(["2027-03-15"]);
    });

    it("returns null when the schedule ends before the resume date", () => {
        expect(resumeSchedule(schedule("2027-01-15", MONTHLY, { endDate: "2027-03-15" }), 2, "2027-04-01")).toBeNull();
    });

    it("works for day-based intervals too", () => {
        const s = schedule("2027-01-01", { unit: "DAY", value: 45 });
        const resumed = resumeSchedule(s, 2, "2027-03-01") as RecurrenceSchedule;

        // Cadence: 1 Jan, 15 Feb, 1 Apr ... -> 1 Apr is the first on/after 1 Mar.
        expect(resumed.anchorDate).toBe("2027-04-01");
        expect(resumed.anchorDayOfMonth).toBeNull();
    });
});

// ---------------------------------------------------------------------
// Due-date facts for reminders and status
// ---------------------------------------------------------------------

describe("days until due", () => {
    it("is 0 on the due date, positive before it and negative when overdue", () => {
        expect(daysUntilDue("2027-01-15", "2027-01-15")).toBe(0);
        expect(daysUntilDue("2027-01-15", "2027-01-08")).toBe(7);
        expect(daysUntilDue("2027-01-15", "2027-01-20")).toBe(-5);
        expect(daysUntilDue("2027-01-05", "2026-12-29")).toBe(7);
        expect(daysUntilDue("2028-03-01", "2028-02-28")).toBe(2);
    });
});

describe("reminders", () => {
    it("accepts every preset and custom lead times up to the maximum", () => {
        for (const days of REMINDER_LEAD_DAY_PRESETS) {
            expect(reminderLeadDaysError(days)).toBeNull();
        }

        expect(reminderLeadDaysError(MAX_REMINDER_LEAD_DAYS)).toBeNull();
        expect(reminderLeadDaysError(0)).not.toBeNull();
        expect(reminderLeadDaysError(MAX_REMINDER_LEAD_DAYS + 1)).not.toBeNull();
        expect(reminderLeadDaysError(2.5)).not.toBeNull();
    });

    it("computes reminder dates across year and leap-year boundaries", () => {
        expect(reminderDate("2027-01-05", 7)).toBe("2026-12-29");
        expect(reminderDate("2028-03-15", 30)).toBe("2028-02-14");
        expect(reminderDate("2027-03-15", 30)).toBe("2027-02-13");
        expect(reminderDate("2027-01-15", 1)).toBe("2027-01-14");
        expect(() => reminderDate("2027-01-15", 0)).toThrow(RangeError);
        expect(() => reminderDate("1000-01-01", 1)).toThrow(RangeError);
    });
});
