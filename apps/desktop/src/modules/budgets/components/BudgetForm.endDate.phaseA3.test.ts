import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { budgetEndDateRequired } from "./BudgetForm";

// Phase A3 (D4) regression: the Budget form used to clear `endDate` and
// disable the field whenever the period was not CUSTOM, so opening Edit
// on a Monthly budget with an end date and pressing Save silently made
// it open-ended. This repo has no component-render setup (vitest runs in
// a node environment), so the rule is checked through the exported
// helper plus a guard on the component source.

const source = readFileSync(
    fileURLToPath(new URL("./BudgetForm.tsx", import.meta.url)),
    "utf8"
).replace(/\r\n/g, "\n");

describe("BudgetForm end date (Phase A3, D4)", () => {
    it("requires an end date only for CUSTOM budgets", () => {
        expect(budgetEndDateRequired("CUSTOM")).toBe(true);

        for (const periodType of ["MONTHLY", "QUARTERLY", "YEARLY", "", null, undefined]) {
            expect(budgetEndDateRequired(periodType)).toBe(false);
        }
    });

    it("never programmatically clears the end date", () => {
        expect(source).not.toMatch(/setValue\(\s*"endDate"\s*,\s*""/);
    });

    it("keeps the end date field editable for every period type", () => {
        const endDateInput = source.slice(
            source.indexOf('"endDate"'),
            source.indexOf("form.formState.errors.endDate")
        );

        expect(endDateInput).toContain("disabled={loading}");
        expect(endDateInput).not.toContain('periodType !== "CUSTOM"');
    });
});
