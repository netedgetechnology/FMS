import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { describe, expect, it } from "vitest";

import {
    UpcomingEMICardView,
    UpcomingEMIScheduleList,
    formatEmiCountdown,
    formatEmiDueDate,
    summarizeEmis,
    type EMI,
} from "./UpcomingEMICard";

// ---------------------------------------------------------------------
// Upcoming EMIs - due dates, countdowns and the month summary. Dates used
// to be formatted twice (service DD/MM/YYYY, then the card again through
// new Date()), which blanked the 15th and turned 5 Dec into 12 May.
// ---------------------------------------------------------------------

function emi(id: string, dueDate: string, overrides: Partial<EMI> = {}): EMI {
    return {
        id,
        type: "home",
        title: `Loan ${id}`,
        lender: "Synthetic Bank",
        amount: 1000,
        dueDate,
        dueIn: 5,
        isOverdue: false,
        daysOverdue: 0,
        status: "UPCOMING",
        fromEarlierMonth: false,
        progress: 40,
        ...overrides,
    };
}

describe("formatEmiDueDate", () => {
    it.each([
        ["2026-12-01", "1 Dec 2026"],
        ["2026-12-05", "5 Dec 2026"],
        ["2026-12-15", "15 Dec 2026"],
        ["2026-12-28", "28 Dec 2026"],
        ["2026-12-31", "31 Dec 2026"],
        ["2027-01-05", "5 Jan 2027"],
        ["2027-01-01", "1 Jan 2027"],
        ["2027-02-28", "28 Feb 2027"],
        ["2028-02-29", "29 Feb 2028"],
        ["2026-05-12", "12 May 2026"],
    ])("%s -> %s", (input, expected) => {
        expect(formatEmiDueDate(input)).toBe(expected);
    });

    it("never produces a numeric, ambiguous form", () => {
        for (const day of ["01", "05", "12", "15", "28", "31"]) {
            expect(formatEmiDueDate(`2026-12-${day}`)).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4}/);
        }
    });

    it("is independent of the timezone (reads the string, not a Date)", () => {
        const original = process.env.TZ;
        try {
            for (const tz of ["America/Los_Angeles", "Pacific/Kiritimati", "Asia/Kolkata", "UTC"]) {
                process.env.TZ = tz;
                expect(formatEmiDueDate("2026-12-01")).toBe("1 Dec 2026");
                expect(formatEmiDueDate("2026-12-31")).toBe("31 Dec 2026");
            }
        } finally {
            process.env.TZ = original;
        }
    });

    it("shows a non-date value as it is rather than blanking it", () => {
        expect(formatEmiDueDate("not a date")).toBe("not a date");
        expect(formatEmiDueDate("2026-13-01")).toBe("2026-13-01");
    });
});

describe("formatEmiCountdown", () => {
    it("future, due today and overdue", () => {
        expect(formatEmiCountdown(emi("a", "2026-12-16", { dueIn: 4 }))).toBe("Due in 4 days");
        expect(formatEmiCountdown(emi("a", "2026-12-13", { dueIn: 1 }))).toBe("Due in 1 day");
        expect(formatEmiCountdown(emi("a", "2026-12-12", { dueIn: 0 }))).toBe("Due today");
        expect(formatEmiCountdown(emi("a", "2026-12-08", { dueIn: 0, isOverdue: true, daysOverdue: 4 }))).toBe("Overdue by 4 days");
        expect(formatEmiCountdown(emi("a", "2026-12-11", { dueIn: 0, isOverdue: true, daysOverdue: 1 }))).toBe("Overdue by 1 day");
    });

    it("never shows a negative countdown", () => {
        expect(formatEmiCountdown(emi("a", "2026-12-01", { dueIn: -4 }))).toBe("Due today");
        expect(formatEmiCountdown(emi("a", "2026-12-01", { isOverdue: true, daysOverdue: -2 }))).not.toContain("-");
    });
});

const MIXED: EMI[] = [
    emi("1", "2026-11-30", { isOverdue: true, daysOverdue: 12, dueIn: 0, fromEarlierMonth: true, amount: 2500 }),
    emi("2", "2026-12-05", { isOverdue: true, daysOverdue: 7, dueIn: 0, amount: 25000 }),
    emi("3", "2026-12-12", { dueIn: 0, amount: 1000 }),
    emi("4", "2026-12-15", { dueIn: 3, status: "PARTIAL", amount: 8000 }),
    emi("5", "2026-12-31", { dueIn: 19, amount: 12000, progress: 150 }),
];

describe("summarizeEmis and the card header", () => {
    it("counts the current month and earlier overdue separately", () => {
        expect(summarizeEmis(MIXED)).toEqual({
            dueThisMonthCount: 4,
            dueThisMonthTotal: 46000,
            earlierOverdueCount: 1,
            earlierOverdueTotal: 2500,
        });
    });

    function renderCard(data: EMI[]) {
        return renderToStaticMarkup(
            createElement(MemoryRouter, null, createElement(UpcomingEMICardView, { data, scheduleOpen: false, onScheduleOpenChange: () => {} }))
        );
    }

    it("shows this month's count and the earlier overdue line", () => {
        const html = renderCard(MIXED);

        expect(html).toContain("4 EMIs due this month • ₹46,000");
        expect(html).toContain("+ 1 EMI overdue from earlier months • ₹2,500");
        // Preview stays at two; the rest are behind View Remaining.
        expect(html).toContain("View Remaining 3 EMIs");
    });

    it("omits the earlier-overdue line when there is none", () => {
        const html = renderCard(MIXED.slice(1));

        expect(html).toContain("4 EMIs due this month");
        expect(html).not.toContain("emi-earlier-overdue");
    });

    it("an empty month says so", () => {
        const html = renderCard([]);

        expect(html).toContain("0 EMIs due this month");
        expect(html).toContain("No unpaid EMIs due this month");
        expect(html).not.toContain("View Remaining");
    });

    it("no negative or '/ 30 Days' text anywhere", () => {
        const html = renderCard(MIXED) + renderToStaticMarkup(createElement(UpcomingEMIScheduleList, { data: MIXED }));

        // Visible text only - class names such as border-slate-200/80 aside.
        const text = html.replace(/<[^>]*>/g, " ");

        expect(text).not.toContain("/ 30 Days");
        expect(text).not.toMatch(/-\d/);
        expect(text).not.toMatch(/Due in -/);
        // The progress caption is clamped too.
        expect(html).toContain("100% of principal repaid after this EMI");
    });
});

describe("preview and dialog use the same date and countdown text", () => {
    const dates = (html: string) =>
        [...html.matchAll(/data-testid="emi-due-date">([^<]*)</g)].map(m => m[1]);

    it("the preview's two rows match the dialog's first two rows", () => {
        const card = renderToStaticMarkup(
            createElement(MemoryRouter, null, createElement(UpcomingEMICardView, { data: MIXED, scheduleOpen: false, onScheduleOpenChange: () => {} }))
        );
        const dialog = renderToStaticMarkup(createElement(UpcomingEMIScheduleList, { data: MIXED }));

        expect(dates(card)).toEqual(["30 Nov 2026", "5 Dec 2026"]);
        expect(dates(dialog)).toEqual(["30 Nov 2026", "5 Dec 2026", "12 Dec 2026", "15 Dec 2026", "31 Dec 2026"]);

        for (const text of ["Overdue by 12 days", "Overdue by 7 days"]) {
            expect(card).toContain(text);
            expect(dialog).toContain(text);
        }
        expect(dialog).toContain("Due today");
        expect(dialog).toContain("Due in 3 days");
        expect(dialog).toContain("Status: Partially paid");
    });
});
