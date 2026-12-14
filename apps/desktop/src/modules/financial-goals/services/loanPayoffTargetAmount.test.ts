import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { LoanKind } from "@/modules/loans/types";

import {
    INITIAL_LOAN_TARGET_AMOUNT_TRACKING,
    applyCalculatedTargetAmount,
    calculateLoanPayoffTargetAmount,
    isAutoTargetAmount,
    loanPrincipalProblem,
    shouldOfferCalculatedAmount,
    targetAmountAfterLoanSelectionChange,
    type LoanTargetAmountTracking,
} from "./loanPayoffTargetAmount";
import {
    INITIAL_LOAN_TARGET_DATE_TRACKING,
    calculateLoanPayoffTargetDate,
    targetDateAfterLoanSelectionChange,
    type LoanTargetDateTracking,
} from "./loanPayoffTargetDate";
import { calculateLoanPayoffGoalActuals } from "./goalActuals";

// Aditya Birla Capital's real stored figures (live DB, read-only check):
// principal 13,300,000 = its schedule's total principal; outstanding
// 13,120,426.54; maturity 2041-05-05.
const ABC = { id: "abc", name: "Aditya Birla Capital", principalAmount: 13_300_000, outstandingPrincipal: 13_120_426.54, maturityDate: "2041-05-05", loanKind: LoanKind.TERM_LOAN };
const TATA = { id: "tata", name: "TATA Capital Term", principalAmount: 905_000, outstandingPrincipal: 887_799.25, maturityDate: "2041-03-05", loanKind: LoanKind.TERM_LOAN };
const CAR = { id: "car", name: "Car Loan", principalAmount: 300_000.55, outstandingPrincipal: 120_000, maturityDate: "2029-01-10", loanKind: LoanKind.TERM_LOAN };
const OD = { id: "od", name: "TATA Capital (OD)", principalAmount: 0, outstandingPrincipal: 0, maturityDate: null, loanKind: LoanKind.OVERDRAFT };
const ZERO = { id: "zero", name: "No Principal", principalAmount: 0, outstandingPrincipal: 0, maturityDate: "2030-01-01", loanKind: LoanKind.TERM_LOAN };
// A balance-transfer loan entered with too small a principal: its
// outstanding balance is higher than its recorded "original" principal.
const BT_WRONG = { id: "btw", name: "Takeover (bad principal)", principalAmount: 500_000, outstandingPrincipal: 2_400_000, maturityDate: "2040-01-01", loanKind: LoanKind.TERM_LOAN };
// A takeover recorded correctly: its own record's principal is what the
// new lender disbursed, with sanctioned amount higher (unused limit).
const BT_OK = { id: "bto", name: "Takeover loan", principalAmount: 2_400_000, sanctionedAmount: 3_000_000, outstandingPrincipal: 2_350_000, maturityDate: "2040-06-01", loanKind: LoanKind.TERM_LOAN };
const LOANS = [ABC, TATA, CAR, OD, ZERO, BT_WRONG, BT_OK];

/** Mirrors FinancialGoalForm: amount AND date, each with its own tracking. */
function formSim(initial: { amount?: number; date?: string; loanIds?: string[] } = {}) {
    let amount = initial.amount ?? 0;
    let date = initial.date ?? "";
    let at: LoanTargetAmountTracking = INITIAL_LOAN_TARGET_AMOUNT_TRACKING;
    let dt: LoanTargetDateTracking = INITIAL_LOAN_TARGET_DATE_TRACKING;
    let ids = initial.loanIds ?? [];
    const amountResult = () => calculateLoanPayoffTargetAmount(ids, LOANS);
    return {
        get amount() { return amount; },
        get date() { return date; },
        get amountOffer() { return shouldOfferCalculatedAmount(amount, at, amountResult()); },
        get amountIsAuto() { return isAutoTargetAmount(amount, at, amountResult()); },
        amountResult,
        select(next: string[]) {
            if (next.join("|") === ids.join("|")) return;
            ids = next;
            ({ value: date, tracking: dt } = targetDateAfterLoanSelectionChange(date, dt, calculateLoanPayoffTargetDate(ids, LOANS)));
            ({ value: amount, tracking: at } = targetAmountAfterLoanSelectionChange(amount, at, amountResult()));
        },
        toggle(id: string) { this.select(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]); },
        typeAmount(v: number) { amount = v; at = { manual: true, lastAuto: null }; },
        typeDate(v: string) { date = v; dt = { manual: true, lastAuto: null }; },
        useCalculatedAmount() {
            const r = amountResult();
            if (r.status === "OK") ({ value: amount, tracking: at } = applyCalculatedTargetAmount(r.amount));
        },
    };
}

describe("calculateLoanPayoffTargetAmount", () => {
    it("1. one loan -> its original principal (Aditya Birla Capital -> 13,300,000)", () => {
        expect(calculateLoanPayoffTargetAmount(["abc"], LOANS)).toEqual({ status: "OK", amount: 13_300_000 });
    });

    it("2. several loans -> the sum of their original principal (rounded to paise)", () => {
        expect(calculateLoanPayoffTargetAmount(["abc", "tata", "car"], LOANS)).toEqual({ status: "OK", amount: 14_505_000.55 });
    });

    it("uses principal - never outstanding or sanctioned amount", () => {
        expect(calculateLoanPayoffTargetAmount(["bto"], LOANS)).toEqual({ status: "OK", amount: 2_400_000 });
    });

    it("4. missing / unusable principal blocks the total and names each loan with its reason", () => {
        expect(calculateLoanPayoffTargetAmount(["abc", "od", "zero"], LOANS)).toEqual({
            status: "UNRELIABLE",
            loans: [
                { name: "TATA Capital (OD)", problem: "OVERDRAFT" },
                { name: "No Principal", problem: "NO_PRINCIPAL" },
            ],
        });
        expect(calculateLoanPayoffTargetAmount(["gone"], LOANS)).toEqual({ status: "UNRELIABLE", loans: [{ name: "Unknown loan", problem: "NOT_LOADED" }] });
        expect(loanPrincipalProblem({ ...ABC, principalAmount: Number.NaN })).toBe("NO_PRINCIPAL");
        expect(loanPrincipalProblem({ ...ABC, principalAmount: -5 })).toBe("NO_PRINCIPAL");
    });

    it("5. refinanced / transferred loans: own-record principal is used; a principal below the outstanding balance is rejected", () => {
        expect(loanPrincipalProblem(BT_OK)).toBeNull();
        expect(loanPrincipalProblem(BT_WRONG)).toBe("BELOW_OUTSTANDING");
        expect(calculateLoanPayoffTargetAmount(["abc", "btw"], LOANS)).toEqual({
            status: "UNRELIABLE",
            loans: [{ name: "Takeover (bad principal)", problem: "BELOW_OUTSTANDING" }],
        });
        // a tiny rounding difference is not "below outstanding"
        expect(loanPrincipalProblem({ ...ABC, outstandingPrincipal: 13_300_000.004 })).toBeNull();
    });

    it("no selection -> nothing to calculate", () => {
        expect(calculateLoanPayoffTargetAmount([], LOANS)).toEqual({ status: "NONE" });
    });
});

describe("Target Amount behaviour", () => {
    it("1/3. selecting fills the amount; adding and removing loans recalculates", () => {
        const f = formSim();
        f.toggle("abc");
        expect(f.amount).toBe(13_300_000);
        expect(f.amountIsAuto).toBe(true);
        f.toggle("tata");
        expect(f.amount).toBe(14_205_000);
        f.toggle("abc");
        expect(f.amount).toBe(905_000);
    });

    it("4. adding an unreliable loan resets an untouched auto amount; removing it restores the total", () => {
        const f = formSim();
        f.toggle("abc");
        f.toggle("od");
        expect(f.amount).toBe(0);
        expect(f.amountResult().status).toBe("UNRELIABLE");
        f.toggle("od");
        expect(f.amount).toBe(13_300_000);
    });

    it("6. a manually entered amount survives selection changes and the calculated total is offered", () => {
        const f = formSim();
        f.toggle("abc");
        f.typeAmount(10_000_000);
        f.toggle("tata");
        f.toggle("car");
        expect(f.amount).toBe(10_000_000);
        expect(f.amountOffer).toBe(true);
        f.select([]);
        expect(f.amount).toBe(10_000_000);
    });

    it("7. 'Use calculated amount' applies the LATEST total and restores auto updating", () => {
        const f = formSim();
        f.toggle("abc");
        f.typeAmount(1);
        f.toggle("tata");
        f.useCalculatedAmount();
        expect(f.amount).toBe(14_205_000);
        expect(f.amountOffer).toBe(false);
        f.toggle("tata");
        expect(f.amount).toBe(13_300_000);
    });

    it("8. clearing a manual amount stays manual - no silent auto-population", () => {
        const f = formSim();
        f.toggle("abc");
        f.typeAmount(Number.NaN); // an emptied number input
        f.toggle("tata");
        expect(f.amount).toBeNaN();
        expect(f.amountOffer).toBe(true);
    });

    it("removing all loans resets only an untouched auto amount", () => {
        const auto = formSim();
        auto.select(["abc", "tata"]);
        auto.select([]);
        expect(auto.amount).toBe(0);
    });

    it("9. Edit: opening keeps the saved amount even with loans linked", () => {
        const f = formSim({ amount: 12_000_000, date: "2035-01-01", loanIds: ["abc"] });
        expect(f.amount).toBe(12_000_000);
        expect(f.amountOffer).toBe(false);
        expect(f.amountIsAuto).toBe(false);
    });

    it("10. Edit: changing the linked loans recalculates an untouched field, keeps a manual one", () => {
        const f = formSim({ amount: 12_000_000, loanIds: ["abc"] });
        f.toggle("tata");
        expect(f.amount).toBe(14_205_000);

        const g = formSim({ amount: 12_000_000, loanIds: ["abc"] });
        g.typeAmount(11_000_000);
        g.toggle("tata");
        expect(g.amount).toBe(11_000_000);

        const h = formSim({ amount: 12_000_000, loanIds: ["abc"] });
        h.toggle("od"); // can't calculate: the saved amount is kept, not reset
        expect(h.amount).toBe(12_000_000);
    });

    it("11. amount and date overrides are independent", () => {
        const f = formSim();
        f.toggle("abc");
        f.typeDate("2035-12-31");
        f.toggle("tata");
        expect(f.date).toBe("2035-12-31"); // manual date kept
        expect(f.amount).toBe(14_205_000); // amount still automatic

        const g = formSim();
        g.toggle("abc");
        g.typeAmount(5_000_000);
        g.toggle("car");
        expect(g.amount).toBe(5_000_000); // manual amount kept
        expect(g.date).toBe("2041-05-05"); // date still automatic (latest)
    });
});

describe("13. Current Amount calculation is unchanged by the auto target", () => {
    it("Aditya Birla Capital: target = principal -> current amount = principal repaid", () => {
        const result = calculateLoanPayoffGoalActuals(
            { id: "g", currencyId: "INR", targetAmount: 13_300_000 },
            [{ id: "l1", goalId: "g", loanId: "abc", isActive: true } as never],
            { loansById: new Map([["abc", { ...ABC, status: "ACTIVE", currencyId: "INR" }]]) } as never
        );
        expect(result.totals.outstandingDebt).toBe(13_120_426.54);
        expect(result.totals.currentAmount).toBe(179_573.46);
    });
});

describe("14. wiring: Loan Payoff only, independent of the date", () => {
    const form = readFileSync(path.resolve(__dirname, "../components/FinancialGoalForm.tsx"), "utf-8");

    it("only Loan Payoff mode calculates an amount; messages are gated on isLoanMode", () => {
        expect(form).toMatch(/isLoanMode\s*\?\s*calculateLoanPayoffTargetAmount\(\s*selectedLoanIds,\s*loans\s*\)\s*:\s*\(\{ status: "NONE" \} as const\)/);
        expect(form).toMatch(/\{isLoanMode &&\s*loanPayoffAmount\.status ===\s*"UNRELIABLE"/);
        expect(form).toMatch(/\{isLoanMode &&\s*loanPayoffAmount\.status === "OK" &&\s*shouldOfferCalculatedAmount\(/);
    });

    it("the amount has its own tracking, set manual only by editing the amount input", () => {
        expect(form).toMatch(/register\("targetAmount", \{\s*valueAsNumber: true,[\s\S]*?onChange: \(\) =>\s*setTargetAmountTracking\(\{\s*manual: true,\s*lastAuto: null,\s*\}\)/);
        expect(form).toMatch(/register\("targetDate", \{[\s\S]*?onChange: \(\) =>\s*setTargetDateTracking\(/);
        expect(form).toMatch(/setTargetAmountTracking\(\s*INITIAL_LOAN_TARGET_AMOUNT_TRACKING\s*\)/);
    });

    it("recalculates in the same selection-change effect as the date (never on open)", () => {
        const effect = form.slice(form.indexOf("previousLoanSelectionKey.current = loanSelectionKey;"), form.indexOf("}, [loanSelectionKey]);"));
        expect(effect).toContain("targetDateAfterLoanSelectionChange(");
        expect(effect).toContain("targetAmountAfterLoanSelectionChange(");
    });

    it("shows the agreed texts", () => {
        expect(form).toContain("Target amount cannot be calculated");
        expect(form).toContain("Use calculated amount");
    });
});
