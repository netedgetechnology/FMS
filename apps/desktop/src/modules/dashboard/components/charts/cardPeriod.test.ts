import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
    cardPeriodView,
    dashboardRangeKey,
    FOLLOW_DASHBOARD_RANGE,
} from "./cardPeriod";

// ---------------------------------------------------------------------
// Cash Flow Overview / Expense Breakdown follow the global Dashboard
// range. Before: each card fetched its own default "30 Days" on mount
// and `fetched ?? data` then ignored the dashboard-range data for good,
// so changing the main range never refreshed these two cards.
// ---------------------------------------------------------------------

const dashboard = { data: [{ day: "2026-11-01", income: 10, expense: 5 }], loading: false };

describe("cardPeriodView", () => {
    it("following the dashboard range shows the dashboard-range data and its loading state", () => {
        expect(cardPeriodView(FOLLOW_DASHBOARD_RANGE, dashboard, null)).toBe(dashboard);
        expect(cardPeriodView(FOLLOW_DASHBOARD_RANGE, { ...dashboard, loading: true }, null).loading).toBe(true);
        // A leftover override fetch is ignored while following.
        expect(cardPeriodView(FOLLOW_DASHBOARD_RANGE, dashboard, { period: "7d", data: [] }).data).toBe(dashboard.data);
    });

    it("an override shows only data fetched for that exact period", () => {
        const seven = { period: "7d" as const, data: [{ day: "x", income: 1, expense: 1 }] };
        expect(cardPeriodView("7d", dashboard, seven)).toEqual({ data: seven.data, loading: false });
    });

    it("an override with no (or another period's) fetch is loading and empty - never stale", () => {
        expect(cardPeriodView("30d", dashboard, null)).toEqual({ data: [], loading: true });
        expect(cardPeriodView("30d", dashboard, { period: "7d", data: dashboard.data })).toEqual({ data: [], loading: true });
    });
});

describe("dashboardRangeKey", () => {
    it("changes exactly when the resolved start or end changes", () => {
        expect(dashboardRangeKey({ start: "2026-11-01", end: "2026-11-30" })).toBe("2026-11-01|2026-11-30");
        expect(dashboardRangeKey({ start: "2026-11-01", end: "2026-11-30" }))
            .not.toBe(dashboardRangeKey({ start: "2026-11-01", end: "2026-12-01" }));
    });
});

const read = (...parts: string[]) => readFileSync(path.resolve(__dirname, ...parts), "utf-8");

describe("card wiring", () => {
    it.each([
        ["CashFlowCard.tsx", "CashFlowPoint", "getCashFlow"],
        ["ExpenseBreakdownCard.tsx", "ExpenseBreakdownItem", "getExpenseBreakdown"],
    ])("%s follows the dashboard range and keeps its own filter as an override", (file, type, fetcher) => {
        const source = read(file);

        expect(source).not.toContain("fetched ?? data");
        expect(source).not.toMatch(/useState<DashboardPeriod>/);
        expect(source).toMatch(new RegExp(
            `useCardPeriod<${type}>\\(\\{\\s*dashboardData: data,\\s*dashboardLoading: loading,\\s*rangeKey,\\s*fetchPeriod: range =>\\s*new DashboardService\\(\\)\\.${fetcher}\\(range\\),`
        ));
        expect(source).toMatch(/<PeriodSelect\s*value=\{period\}\s*onChange=\{setPeriod\}/);
        expect(source).toContain("aria-busy={periodLoading}");
    });

    it("the hook starts and resets to following the range, and drops responses for a period left behind", () => {
        const hook = read("cardPeriod.ts");

        expect(hook).toMatch(/useState<CardPeriod>\(\s*FOLLOW_DASHBOARD_RANGE\s*\)/);
        expect(hook).toMatch(/if \(rangeKey !== followedRangeKey\) \{\s*setFollowedRangeKey\(rangeKey\);\s*setPeriod\(FOLLOW_DASHBOARD_RANGE\);\s*setFetched\(null\);/);
        expect(hook).toMatch(/if \(active\) \{\s*setFetched\(\{ period, data \}\);/);
        expect(hook).toMatch(/return \(\) => \{\s*active = false;\s*\};/);
    });

    it("the period menu offers 'Dashboard range' first", () => {
        const select = read("../common/PeriodSelect.tsx");

        expect(select).toContain('export const DASHBOARD_RANGE_LABEL = "Dashboard range";');
        expect(select.indexOf("options: [FOLLOW_DASHBOARD_RANGE]")).toBeLessThan(select.indexOf('label: "By day"'));
    });
});

describe("Dashboard page wiring", () => {
    const page = read("../../Dashboard.tsx");

    it("resolves the range once and uses it for the load and the cards' key", () => {
        expect(page).toMatch(/const range = useMemo\(\s*\(\) => resolveDashboardRangeSelection\(rangeSelection\),\s*\[rangeSelection\]\s*\);/);
        expect(page).toContain("const rangeKey = dashboardRangeKey(range);");
        expect(page).toMatch(/await service\.getSummary\(\s*range,/);
        expect(page).toContain("}, [rangeKey, defaultCurrency]);");
    });

    it("keeps the latest-request guard so an older response can't overwrite a newer range", () => {
        expect(page).toContain("const requestId = requestGuard.current.start();");
        expect(page.match(/!requestGuard\.current\.isStale\(\s*requestId\s*\)/g)?.length).toBe(3);
    });

    it("passes the range key and loading state to every period-dependent card", () => {
        for (const card of ["CashFlowCard", "ExpenseBreakdownCard"]) {
            expect(page).toMatch(new RegExp(`<${card}\\s*data=\\{[^}]+\\}\\s*loading=\\{loading\\}\\s*rangeKey=\\{rangeKey\\}`));
        }
        expect(page).toMatch(/<TopSpendingCategoriesCard\s*data=\{dashboardSummary\.topSpendingCategories\}\s*loading=\{loading\}/);
    });

    it("a failed load clears the previous range's figures and shows '—', not stale numbers", () => {
        expect(page).toMatch(/setSummary\(null\);\s*setError\(/);
        expect(page).toContain('error && !summary ? "—" : formatMoney(value)');
    });
});
