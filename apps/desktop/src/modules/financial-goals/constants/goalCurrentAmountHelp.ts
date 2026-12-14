import type { FinancialGoalMode } from "../types";

// ---------------------------------------------------------------------
// Help text for the goal form's "Current Amount" field.
//
// What Current Amount means depends on the Goal Mode first (see
// types/FinancialGoal.ts's FinancialGoalMode and services/goalActuals.ts),
// then - only for a Manual goal - on the goal's Category:
//  - MANUAL: the user types it, and progress is currentAmount /
//    targetAmount. For a Debt & Liabilities goal that means the amount
//    already REPAID (not the outstanding balance, which would show the
//    wrong progress); for every other category, what is already saved /
//    invested / set aside.
//  - Linked modes: read-only, calculated by services/goalActuals.ts - the
//    text says how, so the help never asks the user to type anything.
// Text only - it never changes how anything is calculated or saved.
// ---------------------------------------------------------------------

export const DEBT_GOAL_CATEGORY = "DEBT_LIABILITIES";

export const CURRENT_AMOUNT_HELP = {
    manualDebt:
        "Enter the total amount of debt you have already repaid toward this goal. Do not enter the outstanding debt balance. If you have not made any progress yet, enter 0.",
    manual:
        "Enter how much you have already saved, invested or set aside toward this goal. If you have not started yet, enter 0.",
    accountLinked:
        "Calculated automatically - the combined current balance of the accounts linked to this goal. You don't enter it here.",
    debtPayoffLinked:
        "Calculated automatically as the amount paid off - your Target Amount minus the current outstanding balance of the linked liability accounts. You don't enter it here.",
    categoryLinked:
        "Calculated automatically - the total of income transactions in the linked categories, from when the goal was created up to its target date (or today). You don't enter it here.",
    loanPayoffLinked:
        "Calculated automatically as the amount paid off - your Target Amount minus the current outstanding principal of the linked active loans. You don't enter it here.",
    investmentLinked:
        "Calculated automatically - the combined current value of the linked active investments. You don't enter it here.",
} as const;

export function currentAmountHelpText(
    goalMode: FinancialGoalMode | string | null | undefined,
    goalCategory: string | null | undefined
): string {
    switch (goalMode) {
        case "ACCOUNT_LINKED":
            return CURRENT_AMOUNT_HELP.accountLinked;
        case "DEBT_PAYOFF_LINKED":
            return CURRENT_AMOUNT_HELP.debtPayoffLinked;
        case "CATEGORY_CONTRIBUTION_LINKED":
            return CURRENT_AMOUNT_HELP.categoryLinked;
        case "LOAN_PAYOFF_LINKED":
            return CURRENT_AMOUNT_HELP.loanPayoffLinked;
        case "INVESTMENT_LINKED":
            return CURRENT_AMOUNT_HELP.investmentLinked;
        default:
            // MANUAL (and any unknown value, which the form treats as
            // a typed amount).
            return goalCategory === DEBT_GOAL_CATEGORY
                ? CURRENT_AMOUNT_HELP.manualDebt
                : CURRENT_AMOUNT_HELP.manual;
    }
}
