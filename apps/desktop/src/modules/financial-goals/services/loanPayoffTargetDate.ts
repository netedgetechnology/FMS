import type { Loan } from "@/modules/loans/types";

// ---------------------------------------------------------------------
// Loan Payoff goals - Target Date from the linked loans' maturity dates.
//
// Form-only helper (FinancialGoalForm, LOAN_PAYOFF_LINKED mode). The
// authoritative payoff date of a loan is Loan.maturityDate
// (loans.maturity_date): loan creation and interest-rate changes keep it
// equal to the last EMI due date. It is used as-is - never re-derived
// from tenure, start date or EMI count, and never estimated when absent.
// ---------------------------------------------------------------------

export type LoanPayoffDateResult =
    /** No loan selected - nothing to calculate. */
    | { status: "NONE" }
    /** Every selected loan has a valid maturity date; `date` is the latest. */
    | { status: "OK"; date: string }
    /** At least one selected loan has no valid maturity date. */
    | { status: "MISSING"; loanNames: string[] };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date in YYYY-MM-DD form, else null. */
export function validMaturityDate(
    value: string | null | undefined
): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    const match = ISO_DATE.exec(trimmed);
    if (!match) {
        return null;
    }
    const [, y, m, d] = match.map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y &&
        date.getUTCMonth() === m - 1 &&
        date.getUTCDate() === d
        ? trimmed
        : null;
}

/**
 * The goal covers every selected loan, so its payoff date is the LATEST
 * maturity date among them. If any selected loan has no valid maturity
 * date (or is not in the loaded list), no date is calculated.
 */
export function calculateLoanPayoffTargetDate(
    selectedLoanIds: readonly string[],
    loans: readonly Pick<Loan, "id" | "name" | "maturityDate">[]
): LoanPayoffDateResult {
    if (selectedLoanIds.length === 0) {
        return { status: "NONE" };
    }

    const byId = new Map(loans.map((loan) => [loan.id, loan]));
    const missing: string[] = [];
    let latest: string | null = null;

    for (const id of selectedLoanIds) {
        const loan = byId.get(id);
        const date = validMaturityDate(loan?.maturityDate);
        if (!date) {
            missing.push(loan?.name ?? "Unknown loan");
            continue;
        }
        if (latest === null || date > latest) {
            latest = date;
        }
    }

    if (missing.length > 0 || latest === null) {
        return { status: "MISSING", loanNames: missing };
    }
    return { status: "OK", date: latest };
}

/**
 * Who owns the Target Date field right now.
 * - `manual`: the user edited the field (typing, picking or clearing it)
 *   since the last time the calculated date was applied. Loan-selection
 *   changes never touch a manual value.
 * - `lastAuto`: the value this feature last wrote into the field, so an
 *   untouched auto-populated value can be recognised (and cleared).
 */
export interface LoanTargetDateTracking {
    manual: boolean;
    lastAuto: string | null;
}

export const INITIAL_LOAN_TARGET_DATE_TRACKING: LoanTargetDateTracking = {
    manual: false,
    lastAuto: null,
};

/**
 * What the Target Date field should hold after the selected loans
 * change. Called only on an actual selection change - never on opening
 * a form, so an Edit form keeps its saved date until the user changes
 * the linked loans.
 */
export function targetDateAfterLoanSelectionChange(
    currentValue: string,
    tracking: LoanTargetDateTracking,
    result: LoanPayoffDateResult
): { value: string; tracking: LoanTargetDateTracking } {
    if (tracking.manual) {
        return { value: currentValue, tracking };
    }

    if (result.status === "OK") {
        return {
            value: result.date,
            tracking: { manual: false, lastAuto: result.date },
        };
    }

    // No date can be calculated (no loans, or a loan without a maturity
    // date): clear only a value this feature put there and nobody has
    // touched since. A saved Edit date or an empty field is left alone.
    const untouchedAuto =
        tracking.lastAuto !== null &&
        currentValue === tracking.lastAuto;

    return {
        value: untouchedAuto ? "" : currentValue,
        tracking: { manual: false, lastAuto: null },
    };
}

/** "Use calculated date": apply it and hand the field back to auto. */
export function applyCalculatedTargetDate(date: string): {
    value: string;
    tracking: LoanTargetDateTracking;
} {
    return { value: date, tracking: { manual: false, lastAuto: date } };
}

/** Show the "Calculated loan payoff date" prompt? */
export function shouldOfferCalculatedDate(
    currentValue: string,
    tracking: LoanTargetDateTracking,
    result: LoanPayoffDateResult
): boolean {
    return (
        tracking.manual &&
        result.status === "OK" &&
        currentValue !== result.date
    );
}

const MONTHS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** "2041-05-05" -> "05 May 2041" (from the parts - no time-zone shift). */
export function formatLoanPayoffDate(iso: string): string {
    const valid = validMaturityDate(iso);
    if (!valid) {
        return iso;
    }
    const [y, m, d] = valid.split("-");
    return `${d} ${MONTHS[Number(m) - 1]} ${y}`;
}
