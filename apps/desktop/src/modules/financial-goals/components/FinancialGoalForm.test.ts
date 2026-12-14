import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import path from "node:path";

import {
    GOAL_MODE_OPTIONS,
    resolveDefaultCurrencyId,
} from "./FinancialGoalForm";

const INR = { id: "cur-inr", code: "INR" };
const USD = { id: "cur-usd", code: "USD" };
const EUR = { id: "cur-eur", code: "EUR" };

describe("resolveDefaultCurrencyId", () => {
    it("new Financial Goal defaults to the application's configured default currency (INR), not currencies[0]/USD", () => {
        // currencies[0] is USD here on purpose - reproduces the reported
        // bug shape (the Add Financial Goal form defaulted to "USD - US
        // Dollar" via currencies.find(c => c.isDefault) / list order,
        // instead of the app's Settings > General default currency).
        const currencies = [USD, INR, EUR];

        expect(
            resolveDefaultCurrencyId(currencies, "INR")
        ).toBe(INR.id);
    });

    it("resolves the current app default (INR) to INR specifically", () => {
        expect(
            resolveDefaultCurrencyId(
                [INR, USD, EUR],
                "INR"
            )
        ).toBe(INR.id);
    });

    it("follows the global default currency setting rather than hard-coding INR", () => {
        // If the application's configured default currency were changed
        // to USD (Settings > General), the goal form must follow that
        // setting, not a hard-coded INR.
        expect(
            resolveDefaultCurrencyId(
                [INR, USD, EUR],
                "USD"
            )
        ).toBe(USD.id);

        expect(
            resolveDefaultCurrencyId(
                [INR, USD, EUR],
                "EUR"
            )
        ).toBe(EUR.id);
    });

    it("falls back to empty string when no currency matches the configured default - never currencies[0]", () => {
        expect(
            resolveDefaultCurrencyId([USD, EUR], "INR")
        ).toBe("");
    });
});

describe("Goal Mode card selector", () => {
    const form = readFileSync(
        path.resolve(__dirname, "FinancialGoalForm.tsx"),
        "utf-8"
    );

    it("offers exactly the six existing Goal Mode identifiers, in the original order", () => {
        expect(GOAL_MODE_OPTIONS.map((o) => o.value)).toEqual([
            "MANUAL",
            "ACCOUNT_LINKED",
            "DEBT_PAYOFF_LINKED",
            "CATEGORY_CONTRIBUTION_LINKED",
            "LOAN_PAYOFF_LINKED",
            "INVESTMENT_LINKED",
        ]);
    });

    it("each card has a title, the agreed short description and an icon", () => {
        expect(
            GOAL_MODE_OPTIONS.map((o) => [o.label, o.description])
        ).toEqual([
            ["Manual Entry", "Update your progress yourself."],
            ["Account-linked", "Track balances from selected accounts."],
            ["Debt Payoff", "Track reduction of outstanding debt."],
            ["Category-linked", "Track transactions in selected categories."],
            ["Loan Payoff", "Track outstanding loan principal."],
            ["Investment-linked", "Track the value of investments."],
        ]);
        for (const option of GOAL_MODE_OPTIONS) {
            expect(option.icon).toBeTruthy();
        }
    });

    it("keeps native radios bound to goalMode (keyboard arrows, whole-card click, locked in Edit)", () => {
        expect(form).toContain('role="radiogroup"');
        expect(form).toMatch(
            /type="radio"\s+value=\{option\.value\}\s+disabled=\{isEdit\}\s+\{\.\.\.register\("goalMode"\)\}/
        );
        expect(form).toContain("has-[input:focus-visible]:ring-2");
        expect(form).toContain(
            "Goal mode can't be changed after creation."
        );
    });
});
