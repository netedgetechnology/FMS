import { readFileSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import {
    CURRENT_AMOUNT_HELP,
    FINANCIAL_GOAL_CATEGORIES,
    currentAmountHelpText,
} from "../constants";
import type { FinancialGoalMode } from "../types";
import { CurrentAmountHelp } from "./CurrentAmountHelp";

// ---------------------------------------------------------------------
// Financial Goals - help icon beside "Current Amount" (Add + Edit forms,
// which share FinancialGoalForm). The text depends on the Goal Mode and,
// for a Manual goal, on the Category. Text only: no calculation, schema
// or save behavior is involved.
// ---------------------------------------------------------------------

const LINKED_MODES: FinancialGoalMode[] = [
    "ACCOUNT_LINKED",
    "DEBT_PAYOFF_LINKED",
    "CATEGORY_CONTRIBUTION_LINKED",
    "LOAN_PAYOFF_LINKED",
    "INVESTMENT_LINKED",
];

describe("currentAmountHelpText - Manual goals depend on the Category", () => {
    it("Debt & Liabilities -> amount already repaid (the requested wording, exactly)", () => {
        expect(currentAmountHelpText("MANUAL", "DEBT_LIABILITIES")).toBe(
            "Enter the total amount of debt you have already repaid toward this goal. Do not enter the outstanding debt balance. If you have not made any progress yet, enter 0."
        );
    });

    it("applies to every Debt & Liabilities subcategory (Debt Reduction, Credit Card, Loan, Mortgage)", () => {
        const debt = FINANCIAL_GOAL_CATEGORIES.find(c => c.value === "DEBT_LIABILITIES")!;
        expect(debt.subcategories.map(s => s.value)).toEqual([
            "DEBT_REDUCTION", "CREDIT_CARD_PAYOFF", "LOAN_REPAYMENT", "MORTGAGE_PAYOFF",
        ]);
        // The text is chosen by Category alone, so every subcategory gets it.
        expect(currentAmountHelpText("MANUAL", debt.value)).toBe(CURRENT_AMOUNT_HELP.manualDebt);
    });

    it("every other Category -> amount already saved / invested / set aside, never the debt text", () => {
        for (const category of FINANCIAL_GOAL_CATEGORIES.filter(c => c.value !== "DEBT_LIABILITIES")) {
            expect(currentAmountHelpText("MANUAL", category.value)).toBe(CURRENT_AMOUNT_HELP.manual);
        }
        expect(CURRENT_AMOUNT_HELP.manual).not.toMatch(/debt/i);
    });

    it("changes when the Category changes", () => {
        expect(currentAmountHelpText("MANUAL", "CORE_PERSONAL_FINANCE"))
            .not.toBe(currentAmountHelpText("MANUAL", "DEBT_LIABILITIES"));
    });

    it("an unknown / missing mode falls back to the Manual text", () => {
        expect(currentAmountHelpText(undefined, "DEBT_LIABILITIES")).toBe(CURRENT_AMOUNT_HELP.manualDebt);
        expect(currentAmountHelpText("SOMETHING_ELSE", null)).toBe(CURRENT_AMOUNT_HELP.manual);
    });
});

describe("currentAmountHelpText - linked modes explain the automatic calculation", () => {
    it("each linked mode has its own text, whatever the Category", () => {
        const expected: Record<string, string> = {
            ACCOUNT_LINKED: CURRENT_AMOUNT_HELP.accountLinked,
            DEBT_PAYOFF_LINKED: CURRENT_AMOUNT_HELP.debtPayoffLinked,
            CATEGORY_CONTRIBUTION_LINKED: CURRENT_AMOUNT_HELP.categoryLinked,
            LOAN_PAYOFF_LINKED: CURRENT_AMOUNT_HELP.loanPayoffLinked,
            INVESTMENT_LINKED: CURRENT_AMOUNT_HELP.investmentLinked,
        };

        for (const mode of LINKED_MODES) {
            for (const category of FINANCIAL_GOAL_CATEGORIES) {
                expect(currentAmountHelpText(mode, category.value)).toBe(expected[mode]);
            }
        }

        expect(new Set(Object.values(expected)).size).toBe(LINKED_MODES.length);
    });

    it("never asks the user to type a figure - the field is read-only in these modes", () => {
        for (const mode of LINKED_MODES) {
            const text = currentAmountHelpText(mode, "DEBT_LIABILITIES");
            expect(text).toMatch(/^Calculated automatically/);
            expect(text).toContain("You don't enter it here.");
            expect(text).not.toMatch(/^Enter /);
        }
    });

    it("debt-style linked modes describe Current Amount as the amount paid off (Target - outstanding), as goalActuals computes it", () => {
        expect(CURRENT_AMOUNT_HELP.debtPayoffLinked).toMatch(/amount paid off.*Target Amount minus the current outstanding balance/);
        expect(CURRENT_AMOUNT_HELP.loanPayoffLinked).toMatch(/amount paid off.*Target Amount minus the current outstanding principal/);

        const actuals = readFileSync(path.resolve(__dirname, "../services/goalActuals.ts"), "utf-8");
        expect(actuals).toContain("goal.targetAmount - outstandingDebt");
    });
});

describe("CurrentAmountHelp icon", () => {
    const html = renderToStaticMarkup(createElement(CurrentAmountHelp, { text: "Some help" }));

    it("is a small, labelled, non-submitting button", () => {
        expect(html).toMatch(/^<button[^>]*type="button"/);
        expect(html).toContain('aria-label="What to enter for Current Amount"');
        expect(html).toContain('data-testid="current-amount-help"');
        expect(html).toContain("<svg");
        expect(html).toContain("text-slate-400");
    });

    it("shows its text only when opened (nothing rendered while closed)", () => {
        expect(html).not.toContain("Some help");
    });

    it("opens on hover as well as click / keyboard, using the shared Popover", () => {
        const source = readFileSync(path.resolve(__dirname, "CurrentAmountHelp.tsx"), "utf-8");
        expect(source).toContain('from "@/components/ui/popover"');
        expect(source).toContain("openOnHover");
        expect(source).toContain("{text}");
    });
});

describe("FinancialGoalForm wiring (Add and Edit share this form)", () => {
    const form = readFileSync(path.resolve(__dirname, "FinancialGoalForm.tsx"), "utf-8");

    it("shows the help beside Current Amount in both the manual input and the auto-calculated view", () => {
        expect(form.match(/<CurrentAmountHelp\s+text=\{currentAmountHelp\}\s*\/>/g)).toHaveLength(2);
    });

    it("the text follows the watched Goal Mode and Category, so it updates as they change", () => {
        expect(form).toMatch(/currentAmountHelpText\(\s*goalMode,\s*selectedCategory\s*\)/);
        expect(form).toContain('const goalMode = watch("goalMode");');
        expect(form).toContain('const selectedCategory = watch("goalCategory");');
    });

    it("the icon sits beside the label, not inside it (clicking the label never toggles the help)", () => {
        expect(form).not.toMatch(/<label[^>]*>\s*Current Amount\s*<CurrentAmountHelp/);
        expect(form).toMatch(/Current Amount\s*<\/label>\s*<CurrentAmountHelp/);
    });

    it("the Current Amount input, its validation and the auto-calculated box are unchanged", () => {
        expect(form).toMatch(/\{\.\.\.register\("currentAmount", \{\s*valueAsNumber: true,\s*\}\)\}/);
        expect(form).toContain("errors.currentAmount.message");
        expect(form).toContain('"Auto-calculated from linked accounts"');
    });

    it("both the Add and Edit dialogs render this form", () => {
        for (const file of ["AddFinancialGoalDialog.tsx", "EditFinancialGoalDialog.tsx"]) {
            expect(readFileSync(path.resolve(__dirname, file), "utf-8")).toContain("<FinancialGoalForm");
        }
    });
});
