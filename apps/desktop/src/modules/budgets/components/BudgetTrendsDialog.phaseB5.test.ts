import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------
// Phase B5 - the trends dialog (source guards; the project has no
// component-rendering test setup). The figures are covered by
// services/budgetTrends.phaseB5.test.ts and
// services/BudgetTrends.service.phaseB5.test.ts.
// ---------------------------------------------------------------------

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8").replace(/\r\n/g, "\n");

const dialog = read("src/modules/budgets/components/BudgetTrendsDialog.tsx");
const page = read("src/modules/budgets/pages/BudgetsPage.tsx");

describe("B5 - budget trends UI", () => {
    it("is opened from the Budgets page header with the page's own inputs", () => {
        expect(page).toContain("Trends");
        expect(page).toMatch(/\{showingTrends && \(\s*<BudgetTrendsDialog[\s\S]*?input=\{comparisonInput\}/);
    });

    it("reads only: no data load, no write, nothing stored", () => {
        expect(dialog).not.toMatch(/Service\(\)|invoke\(|localStorage|sessionStorage/);
        expect(dialog).toContain("computeMonthlySpendingTrend({ ...engine, budgets: scoped,");
        expect(dialog).toContain("computeBudgetPeriodTrend({ ...engine, budgets: input.budgets,");
    });

    it("one filter row scopes both charts: currency, entity, category, window", () => {
        for (const label of ['label="Currency"', 'label="Entity"', 'label="Category"', 'label="Show"']) {
            expect(dialog).toContain(label);
        }
        expect(dialog).toContain("filterBudgetsForTrend(input.budgets, { currencyId, entity, categoryId })");
    });

    it("charts follow the app's conventions, with legends and a table view", () => {
        expect(dialog).toContain("<ResponsiveContainer");
        expect(dialog).toContain("contentStyle={TOOLTIP_STYLE}");
        expect(dialog).toContain('<LegendItem color={SERIES.budgeted} label="Budgeted" />');
        expect(dialog).toContain("Show as table");
        expect(dialog).toMatch(/<Th>Alert at<\/Th>/);
        // One money axis only - never a second y-scale.
        expect(dialog.match(/<YAxis/g)).toHaveLength(2);
        expect(dialog).not.toContain("yAxisId");
    });
});
