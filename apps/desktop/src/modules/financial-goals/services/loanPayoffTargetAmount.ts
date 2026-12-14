import { isOverdraft, type Loan } from "@/modules/loans/types";

// ---------------------------------------------------------------------
// Loan Payoff goals - Target Amount from the linked loans' principal.
//
// Form-only helper (FinancialGoalForm, LOAN_PAYOFF_LINKED mode), the
// amount counterpart of loanPayoffTargetDate.ts with its OWN override
// state, so editing one field never stops the other updating.
//
// Source: Loan.principalAmount (loans.principal_amount) - the amount
// borrowed under that loan record: the gross amount disbursed when
// disbursements are recorded (LoanService.create enforces equality),
// otherwise the principal as entered; immutable once a schedule exists.
// It is also the right basis for this goal: a Loan Payoff goal's Current
// Amount is Target Amount - outstanding principal (goalActuals.ts), so a
// target of the original principal makes Current Amount the principal
// repaid so far.
//
// Refinanced / balance-transferred loans are not a separate concept in
// FinWea: a takeover is its own loan record whose principal is what that
// lender disbursed. A principal that cannot be the original amount of
// the record (missing, <= 0, an overdraft, or below the outstanding
// balance - e.g. a takeover entered with the wrong principal) makes the
// total unreliable, so no total is calculated.
// ---------------------------------------------------------------------

export type LoanPrincipalProblem =
    | "NOT_LOADED"
    | "OVERDRAFT"
    | "NO_PRINCIPAL"
    | "BELOW_OUTSTANDING";

export const LOAN_PRINCIPAL_PROBLEM_TEXT: Record<
    LoanPrincipalProblem,
    string
> = {
    NOT_LOADED: "loan details not available",
    OVERDRAFT: "an overdraft has no original principal",
    NO_PRINCIPAL: "no principal amount recorded",
    BELOW_OUTSTANDING:
        "recorded principal is lower than its outstanding balance",
};

export type LoanPayoffAmountResult =
    /** No loan selected - nothing to calculate. */
    | { status: "NONE" }
    /** Every selected loan has a reliable principal; `amount` is their sum. */
    | { status: "OK"; amount: number }
    /** At least one selected loan has no reliable principal. */
    | {
          status: "UNRELIABLE";
          loans: Array<{ name: string; problem: LoanPrincipalProblem }>;
      };

type PrincipalLoan = Pick<
    Loan,
    | "id"
    | "name"
    | "principalAmount"
    | "outstandingPrincipal"
    | "loanKind"
>;

const round2 = (value: number) =>
    Math.round(value * 100) / 100;

/** Why this loan's principal can't be used, or null when it can. */
export function loanPrincipalProblem(
    loan: PrincipalLoan | undefined
): LoanPrincipalProblem | null {
    if (!loan) {
        return "NOT_LOADED";
    }
    if (isOverdraft(loan)) {
        return "OVERDRAFT";
    }
    const principal = Number(loan.principalAmount);
    if (!Number.isFinite(principal) || principal <= 0) {
        return "NO_PRINCIPAL";
    }
    const outstanding = Number(loan.outstandingPrincipal);
    if (
        Number.isFinite(outstanding) &&
        outstanding > principal + 0.005
    ) {
        return "BELOW_OUTSTANDING";
    }
    return null;
}

/** Sum of the selected loans' original principal, or why there is none. */
export function calculateLoanPayoffTargetAmount(
    selectedLoanIds: readonly string[],
    loans: readonly PrincipalLoan[]
): LoanPayoffAmountResult {
    if (selectedLoanIds.length === 0) {
        return { status: "NONE" };
    }

    const byId = new Map(loans.map((loan) => [loan.id, loan]));
    const unreliable: Array<{
        name: string;
        problem: LoanPrincipalProblem;
    }> = [];
    let total = 0;

    for (const id of selectedLoanIds) {
        const loan = byId.get(id);
        const problem = loanPrincipalProblem(loan);
        if (problem) {
            unreliable.push({
                name: loan?.name ?? "Unknown loan",
                problem,
            });
            continue;
        }
        total += Number(loan!.principalAmount);
    }

    return unreliable.length > 0
        ? { status: "UNRELIABLE", loans: unreliable }
        : { status: "OK", amount: round2(total) };
}

/** Own override state - independent of the Target Date's. */
export interface LoanTargetAmountTracking {
    manual: boolean;
    lastAuto: number | null;
}

export const INITIAL_LOAN_TARGET_AMOUNT_TRACKING: LoanTargetAmountTracking = {
    manual: false,
    lastAuto: null,
};

/** The Add form's empty Target Amount. */
export const EMPTY_TARGET_AMOUNT = 0;

const sameAmount = (a: number, b: number) =>
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    Math.abs(a - b) < 0.005;

/**
 * Target Amount after the selected loans change. Called only on an
 * actual selection change - never on opening a form, so an Edit form
 * keeps its saved amount until the linked loans change.
 */
export function targetAmountAfterLoanSelectionChange(
    currentValue: number,
    tracking: LoanTargetAmountTracking,
    result: LoanPayoffAmountResult
): { value: number; tracking: LoanTargetAmountTracking } {
    if (tracking.manual) {
        return { value: currentValue, tracking };
    }

    if (result.status === "OK") {
        return {
            value: result.amount,
            tracking: { manual: false, lastAuto: result.amount },
        };
    }

    // Nothing reliable to calculate: reset only a value this feature
    // wrote and nobody has touched since. A saved Edit amount is kept.
    const untouchedAuto =
        tracking.lastAuto !== null &&
        sameAmount(currentValue, tracking.lastAuto);

    return {
        value: untouchedAuto ? EMPTY_TARGET_AMOUNT : currentValue,
        tracking: { manual: false, lastAuto: null },
    };
}

/** "Use calculated amount": apply it and hand the field back to auto. */
export function applyCalculatedTargetAmount(amount: number): {
    value: number;
    tracking: LoanTargetAmountTracking;
} {
    return {
        value: amount,
        tracking: { manual: false, lastAuto: amount },
    };
}

/** Show the "Calculated loan principal" prompt? */
export function shouldOfferCalculatedAmount(
    currentValue: number,
    tracking: LoanTargetAmountTracking,
    result: LoanPayoffAmountResult
): boolean {
    return (
        tracking.manual &&
        result.status === "OK" &&
        !sameAmount(currentValue, result.amount)
    );
}

/** Is the field showing the untouched calculated amount? */
export function isAutoTargetAmount(
    currentValue: number,
    tracking: LoanTargetAmountTracking,
    result: LoanPayoffAmountResult
): boolean {
    return (
        !tracking.manual &&
        result.status === "OK" &&
        sameAmount(currentValue, result.amount)
    );
}
