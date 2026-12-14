import { describe, expect, it } from "vitest";

import type { Loan } from "@/modules/loans/types";

import { buildUpcomingEmis } from "./DashboardService";

// ---------------------------------------------------------------------
// Dashboard -> Upcoming EMIs list scope. One meaning everywhere: unpaid
// (UPCOMING/PARTIAL) instalments of active loans due in the current
// calendar month, plus unpaid ones left over from earlier months. PAID
// rows and later months never appear; dueDate stays the stored
// YYYY-MM-DD value (the card formats it, exactly once).
// ---------------------------------------------------------------------

function loan(id: string, overrides: Partial<Loan> = {}): Loan {
    return {
        id,
        name: `Loan ${id}`,
        loanType: "Home Loan",
        principalAmount: 100000,
        lenderInstitutionId: "bank",
        status: "ACTIVE",
        ...overrides,
    } as Loan;
}

let seq = 0;
function row(
    loanId: string,
    dueDate: string,
    status = "UPCOMING",
    totalAmount = 10000,
    paidAmount: number | null = null
) {
    seq += 1;
    return {
        id: `s${seq}-${dueDate}`,
        loanId,
        dueDate,
        status,
        totalAmount,
        paidAmount,
        outstandingPrincipal: 60000,
    };
}

const INSTITUTIONS = new Map([["bank", "Synthetic Bank"]]);
// Local midday, well clear of any calendar-day boundary.
const DEC_12 = new Date(2026, 11, 12, 12, 0, 0);

function build(schedules: ReturnType<typeof row>[], asOf: Date, loans = [loan("A"), loan("B")]) {
    return buildUpcomingEmis({
        loans,
        schedules,
        institutionNames: INSTITUTIONS,
        asOf,
    });
}

describe("buildUpcomingEmis - scope", () => {
    const schedules = [
        row("A", "2027-01-01"), // next month: out of scope
        row("A", "2026-12-31"),
        row("B", "2026-12-15", "PARTIAL", 12000, 4000),
        row("A", "2026-12-12"), // due today
        row("A", "2026-12-05"), // overdue this month
        row("B", "2026-12-01", "PAID", 12000, 12000), // paid: never listed
        row("A", "2026-11-30"), // overdue from an earlier month
        row("Z", "2026-12-20"), // unknown/inactive loan
    ];
    const result = build(schedules, DEC_12);

    it("lists unpaid instalments due this month plus earlier overdue, in due order", () => {
        expect(result.map(e => e.dueDate)).toEqual([
            "2026-11-30",
            "2026-12-05",
            "2026-12-12",
            "2026-12-15",
            "2026-12-31",
        ]);
    });

    it("counts the current calendar month separately from earlier months", () => {
        expect(result.filter(e => !e.fromEarlierMonth)).toHaveLength(4);
        expect(result.filter(e => e.fromEarlierMonth).map(e => e.dueDate)).toEqual(["2026-11-30"]);
    });

    it("excludes PAID instalments and next-month instalments", () => {
        expect(result.some(e => e.dueDate === "2026-12-01")).toBe(false);
        expect(result.some(e => e.dueDate === "2027-01-01")).toBe(false);
        expect(result.every(e => e.status === "UPCOMING" || e.status === "PARTIAL")).toBe(true);
    });

    it("handles a partially paid instalment: remaining amount, PARTIAL status", () => {
        const partial = result.find(e => e.dueDate === "2026-12-15")!;

        expect(partial.status).toBe("PARTIAL");
        expect(partial.amount).toBe(8000);
        expect(partial.isOverdue).toBe(false);
        expect(partial.dueIn).toBe(3);
    });

    it("derives future, due-today and overdue with no negative countdowns", () => {
        const by = (d: string) => result.find(e => e.dueDate === d)!;

        expect(by("2026-12-31")).toMatchObject({ dueIn: 19, isOverdue: false, daysOverdue: 0 });
        expect(by("2026-12-12")).toMatchObject({ dueIn: 0, isOverdue: false, daysOverdue: 0 });
        expect(by("2026-12-05")).toMatchObject({ dueIn: 0, isOverdue: true, daysOverdue: 7 });
        expect(by("2026-11-30")).toMatchObject({ dueIn: 0, isOverdue: true, daysOverdue: 12 });

        for (const entry of result) {
            expect(entry.dueIn).toBeGreaterThanOrEqual(0);
            expect(entry.daysOverdue).toBeGreaterThanOrEqual(0);
        }
    });

    it("keeps the stored YYYY-MM-DD due date (no pre-formatting)", () => {
        for (const entry of result) {
            expect(entry.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }
    });

    it("is not capped at five entries", () => {
        const many = Array.from({ length: 8 }, (_, i) =>
            row(i % 2 ? "A" : "B", `2026-12-${String(13 + i).padStart(2, "0")}`)
        );

        expect(build(many, DEC_12)).toHaveLength(8);
    });

    it("skips loans that are not ACTIVE", () => {
        const closed = build([row("C", "2026-12-20")], DEC_12, [loan("C", { status: "CLOSED" } as Partial<Loan>)]);

        expect(closed).toEqual([]);
    });
});

describe("buildUpcomingEmis - month, year and leap-year boundaries", () => {
    it("on 31 Dec, 1 Jan of the next year is out of scope", () => {
        const result = build([row("A", "2026-12-31"), row("A", "2027-01-01")], new Date(2026, 11, 31, 12));

        expect(result.map(e => [e.dueDate, e.dueIn, e.isOverdue])).toEqual([["2026-12-31", 0, false]]);
    });

    it("on 1 Jan, an unpaid 31 Dec instalment is overdue from an earlier month", () => {
        const result = build([row("A", "2026-12-31"), row("A", "2027-01-01"), row("A", "2027-01-31")], new Date(2027, 0, 1, 12));

        expect(result.map(e => [e.dueDate, e.fromEarlierMonth, e.isOverdue, e.daysOverdue, e.dueIn])).toEqual([
            ["2026-12-31", true, true, 1, 0],
            ["2027-01-01", false, false, 0, 0],
            ["2027-01-31", false, false, 0, 30],
        ]);
    });

    it("leap-year February: 29 Feb is in February's scope, 1 Mar is not", () => {
        const result = build([row("A", "2028-02-29"), row("A", "2028-03-01"), row("A", "2028-02-28")], new Date(2028, 1, 28, 12));

        expect(result.map(e => [e.dueDate, e.dueIn])).toEqual([
            ["2028-02-28", 0],
            ["2028-02-29", 1],
        ]);
    });

    it("on 1 Mar of a leap year, 29 Feb is overdue by 1 day", () => {
        const [entry] = build([row("A", "2028-02-29")], new Date(2028, 2, 1, 0, 5));

        expect(entry).toMatchObject({ isOverdue: true, daysOverdue: 1, fromEarlierMonth: true });
    });

    it("counts whole calendar days regardless of the time of day", () => {
        for (const hour of [0, 6, 23]) {
            const [entry] = build([row("A", "2026-12-28")], new Date(2026, 11, 12, hour, 59));

            expect(entry.dueIn).toBe(16);
        }
    });
});
