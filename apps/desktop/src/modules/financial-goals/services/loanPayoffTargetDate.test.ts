import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
    INITIAL_LOAN_TARGET_DATE_TRACKING,
    applyCalculatedTargetDate,
    calculateLoanPayoffTargetDate,
    formatLoanPayoffDate,
    shouldOfferCalculatedDate,
    targetDateAfterLoanSelectionChange,
    validMaturityDate,
    type LoanTargetDateTracking,
} from "./loanPayoffTargetDate";
import { GOAL_DEBT_ACCOUNT_TYPES, roleForGoalMode } from "../constants";

const ABC = { id: "abc", name: "Aditya Birla Capital", maturityDate: "2041-05-05" };
const TATA = { id: "tata", name: "TATA Capital Term", maturityDate: "2041-08-05" };
const CAR = { id: "car", name: "Car Loan", maturityDate: "2029-01-10" };
const NODATE = { id: "nodate", name: "Legacy Loan", maturityDate: null };
const LOANS = [ABC, TATA, CAR, NODATE];

/**
 * Mirrors FinancialGoalForm: the field value, the tracking state, and the
 * selection - recalculating only on an actual selection change, exactly
 * as the form's effect does.
 */
function formSim(initial: { targetDate?: string; loanIds?: string[] } = {}) {
    let value = initial.targetDate ?? "";
    let tracking: LoanTargetDateTracking = INITIAL_LOAN_TARGET_DATE_TRACKING;
    let ids = initial.loanIds ?? [];
    const result = () => calculateLoanPayoffTargetDate(ids, LOANS);
    return {
        get value() { return value; },
        get tracking() { return tracking; },
        get offer() { return shouldOfferCalculatedDate(value, tracking, result()); },
        result,
        select(next: string[]) {
            if (next.join("|") === ids.join("|")) return;
            ids = next;
            ({ value, tracking } = targetDateAfterLoanSelectionChange(value, tracking, result()));
        },
        toggle(id: string) {
            this.select(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
        },
        type(v: string) { value = v; tracking = { manual: true, lastAuto: null }; },
        useCalculated() {
            const r = result();
            if (r.status === "OK") ({ value, tracking } = applyCalculatedTargetDate(r.date));
        },
    };
}

describe("calculateLoanPayoffTargetDate", () => {
    it("1. one loan -> its maturity date (Aditya Birla Capital -> 2041-05-05)", () => {
        expect(calculateLoanPayoffTargetDate(["abc"], LOANS)).toEqual({ status: "OK", date: "2041-05-05" });
    });

    it("2. several loans -> the LATEST maturity date, whatever the selection order", () => {
        expect(calculateLoanPayoffTargetDate(["car", "tata", "abc"], LOANS)).toEqual({ status: "OK", date: "2041-08-05" });
        expect(calculateLoanPayoffTargetDate(["abc", "car"], LOANS)).toEqual({ status: "OK", date: "2041-05-05" });
    });

    it("5. any selected loan without a maturity date blocks the calculation and is named", () => {
        expect(calculateLoanPayoffTargetDate(["abc", "nodate"], LOANS)).toEqual({ status: "MISSING", loanNames: ["Legacy Loan"] });
    });

    it("6. invalid / malformed / unknown maturity dates are treated as missing, never guessed", () => {
        const odd = [
            { id: "a", name: "Empty", maturityDate: "" },
            { id: "b", name: "Garbage", maturityDate: "not-a-date" },
            { id: "c", name: "Impossible", maturityDate: "2041-02-30" },
            { id: "d", name: "Wrong format", maturityDate: "05/05/2041" },
        ];
        for (const loan of odd) {
            expect(calculateLoanPayoffTargetDate([loan.id], odd)).toEqual({ status: "MISSING", loanNames: [loan.name] });
        }
        expect(calculateLoanPayoffTargetDate(["gone"], LOANS)).toEqual({ status: "MISSING", loanNames: ["Unknown loan"] });
        expect(validMaturityDate(" 2041-05-05 ")).toBe("2041-05-05");
        expect(validMaturityDate(undefined)).toBeNull();
    });

    it("no selection -> nothing to calculate", () => {
        expect(calculateLoanPayoffTargetDate([], LOANS)).toEqual({ status: "NONE" });
    });

    it("formats the payoff date as 05 May 2041", () => {
        expect(formatLoanPayoffDate("2041-05-05")).toBe("05 May 2041");
        expect(formatLoanPayoffDate("2029-01-10")).toBe("10 Jan 2029");
    });
});

describe("Target Date behaviour (Add form)", () => {
    it("1/3. selecting a loan fills the date; adding a later-maturing loan recalculates", () => {
        const f = formSim();
        f.toggle("abc");
        expect(f.value).toBe("2041-05-05");
        f.toggle("tata");
        expect(f.value).toBe("2041-08-05");
        expect(f.offer).toBe(false);
    });

    it("4. removing a loan recalculates", () => {
        const f = formSim();
        f.select(["abc", "tata"]);
        expect(f.value).toBe("2041-08-05");
        f.toggle("tata");
        expect(f.value).toBe("2041-05-05");
    });

    it("5. adding a loan without a maturity date clears an untouched auto date (no silent ignore)", () => {
        const f = formSim();
        f.toggle("abc");
        f.toggle("nodate");
        expect(f.value).toBe("");
        expect(f.result().status).toBe("MISSING");
        f.toggle("nodate");
        expect(f.value).toBe("2041-05-05");
    });

    it("7. a manually entered date survives every selection change", () => {
        const f = formSim();
        f.toggle("abc");
        f.type("2035-12-31");
        f.toggle("tata");
        f.toggle("abc");
        f.select([]);
        expect(f.value).toBe("2035-12-31");
        expect(f.tracking.manual).toBe(true);
    });

    it("manual date before any loan is chosen is kept, and the calculated date is offered", () => {
        const f = formSim();
        f.type("2030-01-01");
        f.toggle("abc");
        expect(f.value).toBe("2030-01-01");
        expect(f.offer).toBe(true);
    });

    it("8. clearing a manual date stays manual - no silent auto-population", () => {
        const f = formSim();
        f.toggle("abc");
        f.type("2035-12-31");
        f.type("");
        f.toggle("tata");
        expect(f.value).toBe("");
        expect(f.offer).toBe(true);
    });

    it("9. 'Use calculated date' applies the LATEST calculated date and returns to auto", () => {
        const f = formSim();
        f.toggle("abc");
        f.type("2035-12-31");
        f.toggle("tata");
        expect(f.offer).toBe(true);
        f.useCalculated();
        expect(f.value).toBe("2041-08-05");
        expect(f.tracking).toEqual({ manual: false, lastAuto: "2041-08-05" });
        expect(f.offer).toBe(false);
        f.toggle("tata"); // back to auto: follows the selection again
        expect(f.value).toBe("2041-05-05");
    });

    it("no offer when the manual date already equals the calculated one", () => {
        const f = formSim();
        f.toggle("abc");
        f.type("2041-05-05");
        expect(f.offer).toBe(false);
    });

    it("10. removing all loans clears only an untouched auto-populated date", () => {
        const auto = formSim();
        auto.select(["abc", "car"]);
        auto.select([]);
        expect(auto.value).toBe("");

        const manual = formSim();
        manual.select(["abc"]);
        manual.type("2040-01-01");
        manual.select([]);
        expect(manual.value).toBe("2040-01-01");
    });
});

describe("Target Date behaviour (Edit form)", () => {
    it("11. opening keeps the saved date even with loans already linked (no change = no recalculation)", () => {
        const f = formSim({ targetDate: "2030-06-30", loanIds: ["abc"] });
        expect(f.value).toBe("2030-06-30");
        expect(f.offer).toBe(false);
    });

    it("12. changing the linked loans recalculates; a manual edit is preserved", () => {
        const f = formSim({ targetDate: "2030-06-30", loanIds: ["abc"] });
        f.toggle("tata");
        expect(f.value).toBe("2041-08-05");

        const g = formSim({ targetDate: "2030-06-30", loanIds: ["abc"] });
        g.type("2031-01-01");
        g.toggle("tata");
        expect(g.value).toBe("2031-01-01");
    });

    it("a saved (not auto) date is never cleared when the new selection can't be calculated", () => {
        const f = formSim({ targetDate: "2030-06-30", loanIds: ["abc"] });
        f.toggle("nodate");
        expect(f.value).toBe("2030-06-30");
    });
});

describe("FinancialGoalForm wiring", () => {
    const form = readFileSync(
        path.resolve(__dirname, "../components/FinancialGoalForm.tsx"),
        "utf-8"
    );

    it("13. only Loan Payoff mode calculates a date; every message is gated on isLoanMode", () => {
        expect(form).toMatch(/isLoanMode\s*\?\s*calculateLoanPayoffTargetDate\(\s*selectedLoanIds,\s*loans\s*\)\s*:\s*\(\{ status: "NONE" \} as const\)/);
        expect(form).toContain('const isLoanMode =\n        goalMode === "LOAN_PAYOFF_LINKED";'.replace(/\n/g, form.includes("\r\n") ? "\r\n" : "\n"));
        expect(form).toMatch(/\{isLoanMode &&\s*loanPayoffDate\.status === "MISSING"/);
        expect(form).toMatch(/\{isLoanMode &&\s*shouldOfferCalculatedDate\(/);
        // Debt Payoff / the other modes keep their own rules, untouched.
        expect(GOAL_DEBT_ACCOUNT_TYPES).toEqual(["CREDIT_CARD"]);
        expect(roleForGoalMode("DEBT_PAYOFF_LINKED")).toBe("LIABILITY");
        expect(roleForGoalMode("ACCOUNT_LINKED")).toBe("ASSET");
        for (const mode of ["MANUAL", "CATEGORY_CONTRIBUTION_LINKED", "INVESTMENT_LINKED", "LOAN_PAYOFF_LINKED"] as const) {
            expect(roleForGoalMode(mode)).toBeNull();
        }
    });

    it("recalculates only on a real selection change, and the baseline is reset with the form", () => {
        expect(form).toMatch(/previousLoanSelectionKey\.current ===\s*loanSelectionKey/);
        expect(form).toMatch(/\}, \[loanSelectionKey\]\);/);
        expect(form).toMatch(/reset\(defaultValues\);\s*previousLoanSelectionKey\.current = \(\s*defaultValues\.loanIds \?\? \[\]\s*\)\.join\("\|"\);/);
    });

    it("a user edit of Target Date (incl. clearing) marks it manual", () => {
        expect(form).toMatch(/register\("targetDate", \{[\s\S]*?onChange: \(\) =>\s*setTargetDateTracking\(\{\s*manual: true,\s*lastAuto: null,\s*\}\)/);
    });

    it("shows the agreed messages", () => {
        expect(form).toContain("Target date cannot be calculated");
        expect(form).toContain("Calculated loan payoff date:");
        expect(form).toContain("Use calculated date");
    });
});
