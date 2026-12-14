import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

// Regression: Edit -> Save Changes silently failed for every linked Goal
// Mode. The Edit form starts with empty link selections (links are
// managed by the Manage ... dialogs), but it validated with the Add
// schema, whose "select at least one linked item" rules then blocked
// the save - and the error rendered only inside the Add-only pickers.

let db: DatabaseSync;

const fakeProvider = {
    async execute(sql: string, binds: unknown[] = []) {
        db.prepare(sql).run(...(binds as never[]));
    },
    async select(sql: string, binds: unknown[] = []) {
        return db.prepare(sql).all(...(binds as never[]));
    },
    async beginTransaction() { db.exec("BEGIN"); },
    async commit() { db.exec("COMMIT"); },
    async rollback() { db.exec("ROLLBACK"); },
};

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: { getInstance: () => fakeProvider },
}));

const { financialGoalSchema, financialGoalEditSchema } = await import("./financialGoalSchema");
const { FinancialGoalService } = await import("../services/FinancialGoalService");
const { GoalLoanLinkRepository } = await import("../repositories");

type Mode =
    | "MANUAL"
    | "ACCOUNT_LINKED"
    | "DEBT_PAYOFF_LINKED"
    | "CATEGORY_CONTRIBUTION_LINKED"
    | "LOAN_PAYOFF_LINKED"
    | "INVESTMENT_LINKED";

const LINKED_MODES: Array<[Mode, "accountIds" | "categoryIds" | "loanIds" | "investmentIds", string]> = [
    ["ACCOUNT_LINKED", "accountIds", "Select at least one account to link."],
    ["DEBT_PAYOFF_LINKED", "accountIds", "Select at least one account to link."],
    ["CATEGORY_CONTRIBUTION_LINKED", "categoryIds", "Select at least one category to link."],
    ["LOAN_PAYOFF_LINKED", "loanIds", "Select at least one loan to link."],
    ["INVESTMENT_LINKED", "investmentIds", "Select at least one investment to link."],
];

/** What the Edit form holds for an existing goal: links never loaded. */
function editValues(goalMode: Mode) {
    return {
        name: "Existing goal",
        goalCategory: "CORE_PERSONAL_FINANCE",
        goalSubcategory: "SAVINGS",
        goalMode,
        targetAmount: 500_000,
        currentAmount: 0,
        currencyId: "INR",
        targetDate: "2041-05-05",
        priority: 2,
        status: "ACTIVE" as const,
        notes: "",
        accountIds: [],
        categoryIds: [],
        loanIds: [],
        investmentIds: [],
    };
}

describe("validation: Add keeps the linked-item rules, Edit does not need them", () => {
    it.each(LINKED_MODES)("%s - an existing goal validates for Edit with no selections", (mode) => {
        expect(financialGoalEditSchema.safeParse(editValues(mode)).success).toBe(true);
    });

    it.each(LINKED_MODES)("5. %s - the Add form still requires a linked item", (mode, field, message) => {
        const result = financialGoalSchema.safeParse(editValues(mode));
        expect(result.success).toBe(false);
        expect(result.error?.issues).toEqual([
            expect.objectContaining({ path: [field], message }),
        ]);
        expect(
            financialGoalSchema.safeParse({ ...editValues(mode), [field]: ["x-1"] }).success
        ).toBe(true);
    });

    it("8. Manual goals validate the same in Add and Edit", () => {
        expect(financialGoalSchema.safeParse(editValues("MANUAL")).success).toBe(true);
        expect(financialGoalEditSchema.safeParse(editValues("MANUAL")).success).toBe(true);
    });

    it("Edit still enforces every ordinary field rule", () => {
        const bad = { ...editValues("LOAN_PAYOFF_LINKED"), name: " ", targetAmount: 0, priority: 11 };
        const result = financialGoalEditSchema.safeParse(bad);
        expect(result.success).toBe(false);
        expect(result.error?.issues.map((i) => i.path[0]).sort()).toEqual(["name", "priority", "targetAmount"]);
    });
});

// --- Real SQL: update an existing goal, links must be untouched -------

const LINK_TABLES = [
    ["goal_account_links", "account_id"],
    ["goal_category_links", "category_id"],
    ["goal_loan_links", "loan_id"],
    ["goal_investment_links", "investment_id"],
] as const;

function createSchema() {
    db = new DatabaseSync(":memory:");
    db.exec(`
        CREATE TABLE goals (
            id TEXT PRIMARY KEY, name TEXT, goal_type TEXT, goal_category TEXT, goal_subcategory TEXT,
            goal_mode TEXT NOT NULL, target_amount REAL, current_amount REAL, currency_id TEXT,
            target_date TEXT, priority INTEGER, status TEXT, notes TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT
        );
    `);
    for (const [table, column] of LINK_TABLES) {
        db.exec(`
            CREATE TABLE ${table} (
                id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, ${column} TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                deleted_at TEXT
            );
        `);
    }
}

function seedGoal(id: string, mode: Mode, table: string, column: string, itemIds: string[]) {
    db.prepare(
        `INSERT INTO goals (id, name, goal_type, goal_category, goal_subcategory, goal_mode, target_amount,
                            current_amount, currency_id, target_date, priority, status, notes)
         VALUES (?, 'Old name', 'SAVINGS', 'CORE_PERSONAL_FINANCE', 'SAVINGS', ?, 100, 0, 'INR', NULL, 0, 'ACTIVE', NULL)`
    ).run(id, mode);
    itemIds.forEach((item, i) =>
        db.prepare(`INSERT INTO ${table} (id, goal_id, ${column}) VALUES (?, ?, ?)`).run(`${id}-link-${i}`, id, item)
    );
}

const allLinks = () =>
    LINK_TABLES.flatMap(([table, column]) =>
        db.prepare(`SELECT id, goal_id, ${column} AS item, is_active, deleted_at, updated_at FROM ${table} ORDER BY id`).all()
    );

describe("FinancialGoalService.update preserves linked associations (real SQL)", () => {
    beforeEach(createSchema);

    const CASES: Array<[string, Mode, string, string, string[]]> = [
        ["1. Loan Payoff", "LOAN_PAYOFF_LINKED", "goal_loan_links", "loan_id", ["loan-abc", "loan-tata"]],
        ["2. Category-linked", "CATEGORY_CONTRIBUTION_LINKED", "goal_category_links", "category_id", ["cat-salary"]],
        ["3. Investment-linked", "INVESTMENT_LINKED", "goal_investment_links", "investment_id", ["inv-mf", "inv-ppf"]],
        ["Account-linked", "ACCOUNT_LINKED", "goal_account_links", "account_id", ["acc-sav"]],
        ["Debt Payoff", "DEBT_PAYOFF_LINKED", "goal_account_links", "account_id", ["acc-cc"]],
    ];

    it.each(CASES)("%s: saving edits leaves its links exactly as they were (4. ordinary fields saved)", async (_label, mode, table, column, items) => {
        seedGoal("g1", mode, table, column, items);
        seedGoal("other", "LOAN_PAYOFF_LINKED", "goal_loan_links", "loan_id", ["loan-other"]);
        const before = allLinks();

        await new FinancialGoalService().update({
            id: "g1",
            name: "  New name ",
            goalType: "SAVINGS",
            goalCategory: "CORE_PERSONAL_FINANCE",
            goalSubcategory: "SAVINGS",
            targetAmount: 750_000,
            currentAmount: 0,
            currencyId: "INR",
            targetDate: "2041-05-05",
            priority: 3,
            status: "PAUSED",
            notes: "edited",
        });

        expect(allLinks()).toEqual(before);
        expect(db.prepare("SELECT name, goal_mode, target_amount, target_date, priority, status, notes FROM goals WHERE id = 'g1'").get()).toEqual({
            name: "New name",
            goal_mode: mode,
            target_amount: 750_000,
            target_date: "2041-05-05",
            priority: 3,
            status: "PAUSED",
            notes: "edited",
        });
    });

    it("6. explicit link changes (the Manage Loans dialog's repository calls) still work", async () => {
        seedGoal("g1", "LOAN_PAYOFF_LINKED", "goal_loan_links", "loan_id", ["loan-abc"]);
        const repo = new GoalLoanLinkRepository();
        await repo.create({ id: "new-link", goalId: "g1", loanId: "loan-tata" });
        await repo.softDelete("g1-link-0");
        expect((await repo.listByGoal("g1")).map((l) => l.loanId)).toEqual(["loan-tata"]);
    });
});

// --- Wiring --------------------------------------------------------------

const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), "utf-8");

describe("form and dialog wiring", () => {
    const form = read("../components/FinancialGoalForm.tsx");
    const dialog = read("../components/EditFinancialGoalDialog.tsx");
    const addDialog = read("../components/AddFinancialGoalDialog.tsx");

    it("the form validates Edit with the Edit schema and Add with the Add schema", () => {
        expect(form).toMatch(/zodResolver\(\s*isEdit\s*\?\s*financialGoalEditSchema\s*:\s*financialGoalSchema\s*\)/);
    });

    it("4. an update request carries only the goal's own fields - never link selections", () => {
        const editBlock = form.slice(form.indexOf("if (initialGoal) {"), form.indexOf("return;", form.indexOf("if (initialGoal) {")));
        expect(editBlock).toContain("id: initialGoal.id");
        expect(editBlock).not.toMatch(/\.\.\.values|accountIds|categoryIds|loanIds|investmentIds/);
    });

    it("5. the Add path still sends link selections for its own mode", () => {
        expect(form).toMatch(/loanIds: isLoanLinked\s*\?\s*values\.loanIds/);
        expect(addDialog).toContain("<FinancialGoalForm");
    });

    it("7. a blocked save always shows why, and a failed update shows an error in the Edit dialog", () => {
        expect(form).toMatch(/submitCount > 0 &&\s*invalidMessages\.length > 0/);
        expect(form).toContain("Can't save yet:");
        expect(dialog).toMatch(/catch \(error\) \{[\s\S]*?setSaveError\(/);
        expect(dialog).toContain("Couldn't save changes: {saveError}");
        expect(dialog).toMatch(/role="alert"/);
        // stays open on failure: onClose only after a successful update
        expect(dialog).toMatch(/await onUpdate\(request\);\s*onClose\(\);/);
    });

    it("the repository UPDATE only touches the goals table", () => {
        const repo = read("../repositories/FinancialGoalRepository.ts");
        const update = repo.slice(repo.indexOf("async update("), repo.indexOf("async delete("));
        expect(update).toContain("UPDATE goals");
        expect(update).not.toMatch(/goal_(account|category|loan|investment)_links/);
    });
});
