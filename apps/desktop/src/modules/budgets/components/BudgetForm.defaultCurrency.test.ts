import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, SETTING_KEYS } from "@/modules/settings/constants";

import {
    resolveBudgetDefaultCurrencyId,
    shouldPreselectBudgetCurrency,
} from "./BudgetForm";

// Regression: Settings > General said INR, but Budgets > Add Budget
// opened on "USD - US Dollar". Root cause: BudgetForm preselected
// `currencies[0]`, and useCurrencies() orders by the currencies table's
// own `is_default` flag (still USD from initial seeding), so the first
// currency in the list was USD. A new budget now starts on the Settings
// default currency, resolved to its id - the AccountForm /
// FinancialPlanForm convention.

// The live list order: is_default DESC, code ASC.
const CURRENCIES = [
    { id: "cur-usd", code: "USD" },
    { id: "cur-aud", code: "AUD" },
    { id: "cur-gbp", code: "GBP" },
    { id: "cur-inr", code: "INR" },
];

describe("resolveBudgetDefaultCurrencyId", () => {
    it("picks the Settings default currency, not the first in the list", () => {
        expect(resolveBudgetDefaultCurrencyId(CURRENCIES, "INR")).toBe(
            "cur-inr"
        );
    });

    it("follows a changed Settings default", () => {
        expect(resolveBudgetDefaultCurrencyId(CURRENCIES, "GBP")).toBe(
            "cur-gbp"
        );
        expect(resolveBudgetDefaultCurrencyId(CURRENCIES, "USD")).toBe(
            "cur-usd"
        );
    });

    it("preselects nothing when the default is not in the list (existing convention)", () => {
        expect(resolveBudgetDefaultCurrencyId(CURRENCIES, "JPY")).toBe("");
        expect(resolveBudgetDefaultCurrencyId([], "INR")).toBe("");
    });

    it("uses the app's built-in default when the setting is unavailable", () => {
        // useDisplaySettings falls back to this value; it resolves like
        // any configured code.
        const builtIn = String(
            DEFAULT_SETTINGS[SETTING_KEYS.DEFAULT_CURRENCY]
        );

        expect(builtIn).toBe("INR");
        expect(resolveBudgetDefaultCurrencyId(CURRENCIES, builtIn)).toBe(
            "cur-inr"
        );
    });
});

describe("shouldPreselectBudgetCurrency", () => {
    const base = {
        editingCurrencyId: undefined,
        currencyPickedByUser: false,
        currentCurrencyId: "",
        defaultCurrencyId: "cur-inr",
    };

    it("selects the default for a new, untouched budget", () => {
        expect(shouldPreselectBudgetCurrency(base)).toBe(true);
    });

    it("never touches an edited budget's saved currency", () => {
        expect(
            shouldPreselectBudgetCurrency({
                ...base,
                editingCurrencyId: "cur-usd",
                currentCurrencyId: "cur-usd",
            })
        ).toBe(false);
        expect(
            shouldPreselectBudgetCurrency({
                ...base,
                editingCurrencyId: "cur-usd",
                currentCurrencyId: "",
            })
        ).toBe(false);
    });

    it("never replaces a currency the user picked", () => {
        expect(
            shouldPreselectBudgetCurrency({
                ...base,
                currencyPickedByUser: true,
                currentCurrencyId: "cur-gbp",
            })
        ).toBe(false);
    });

    it("follows the Settings value once it loads while untouched", () => {
        // Initially resolved to the built-in default, then Settings loads
        // another code: the untouched form follows it.
        expect(
            shouldPreselectBudgetCurrency({
                ...base,
                currentCurrencyId: "cur-inr",
                defaultCurrencyId: "cur-gbp",
            })
        ).toBe(true);
    });

    it("does nothing until the default resolves, or when already selected", () => {
        expect(
            shouldPreselectBudgetCurrency({
                ...base,
                defaultCurrencyId: "",
            })
        ).toBe(false);
        expect(
            shouldPreselectBudgetCurrency({
                ...base,
                currentCurrencyId: "cur-inr",
            })
        ).toBe(false);
    });
});

describe("budget creation entry points", () => {
    const source = (file: string) =>
        readFileSync(resolve(__dirname, file), "utf8");

    it("BudgetForm no longer defaults to the first currency in the list", () => {
        // The removed fallback was `currencies[0].id` (the doc comment
        // still names `currencies[0]` to explain why it is not used).
        expect(source("BudgetForm.tsx")).not.toMatch(/currencies\[0\]\.id/);
    });

    it("Edit Budget passes the budget's own saved currency", () => {
        expect(source("EditBudgetDialog.tsx")).toMatch(
            /currencyId:\s*budget\.currencyId/
        );
    });

    it("Add Budget opens the form with no currency of its own", () => {
        const add = source("AddBudgetDialog.tsx");

        expect(add).toMatch(/<BudgetForm/);
        expect(add).not.toMatch(/defaultValues=/);
        expect(add).not.toMatch(/USD/);
    });
});
