import { describe, expect, it } from "vitest";

import {
    formatKpiDueDate,
    hasOverdueEmis,
    overdueCaption,
} from "./loansKpiSummary";

describe("formatKpiDueDate", () => {
    it("formats a calendar date as DD Mon YYYY", () => {
        expect(formatKpiDueDate("2027-01-05")).toBe("05 Jan 2027");
        expect(formatKpiDueDate("2026-12-31")).toBe("31 Dec 2026");
    });

    it("reads the calendar day, ignoring any time part (no UTC shift)", () => {
        expect(formatKpiDueDate("2027-03-01T00:00:00.000Z")).toBe("01 Mar 2027");
    });

    it("returns unparseable input unchanged", () => {
        expect(formatKpiDueDate("05/01/2027")).toBe("05/01/2027");
        expect(formatKpiDueDate("2027-13-01")).toBe("2027-13-01");
    });
});

describe("hasOverdueEmis", () => {
    it("is false with no summary or nothing overdue", () => {
        expect(hasOverdueEmis(null)).toBe(false);
        expect(hasOverdueEmis(undefined)).toBe(false);
        expect(hasOverdueEmis({ overdueCount: 0, overdueAmount: 0 })).toBe(false);
    });

    it("is true when anything is overdue", () => {
        expect(hasOverdueEmis({ overdueCount: 2, overdueAmount: 45210.5 })).toBe(true);
        expect(hasOverdueEmis({ overdueCount: 1, overdueAmount: 0 })).toBe(true);
    });
});

describe("overdueCaption", () => {
    it("describes the overdue count", () => {
        expect(overdueCaption(0)).toBe("No overdue EMIs");
        expect(overdueCaption(1)).toBe("1 instalment overdue");
        expect(overdueCaption(3)).toBe("3 instalments overdue");
    });
});
