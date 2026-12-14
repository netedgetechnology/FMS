import { DatabaseSync } from "node:sqlite";
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";

// The repository extends the Repository base class, which talks to a
// live Tauri SQLite connection. Replace the singleton provider with a
// node:sqlite-backed fake so the repository's real SQL runs end to end.

let db: DatabaseSync;

const fakeProvider = {
    async execute(sql: string, binds: unknown[] = []) {
        db.prepare(sql).run(...(binds as never[]));
    },
    async select(sql: string, binds: unknown[] = []) {
        return db
            .prepare(sql)
            .all(...(binds as never[]));
    },
    async beginTransaction() {
        db.exec("BEGIN");
    },
    async commit() {
        db.exec("COMMIT");
    },
    async rollback() {
        db.exec("ROLLBACK");
    },
};

vi.mock(
    "@/core/database/engine/SQLiteProvider",
    () => ({
        SQLiteProvider: {
            getInstance: () => fakeProvider,
        },
    })
);

import { FinancialPlanRepository } from "./FinancialPlanRepository";
import type { FinancialPlan } from "../types";

function schema(withOwnership = true): string {
    return `
        CREATE TABLE financial_plans (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            plan_type TEXT NOT NULL,
            plan_category TEXT,
            plan_subcategory TEXT,
            period_type TEXT NOT NULL DEFAULT 'MONTHLY',
            start_date TEXT NOT NULL,
            end_date TEXT,
            currency_id TEXT NOT NULL,
            target_amount REAL,
            goal_id TEXT,${
                withOwnership
                    ? `
            finance_type TEXT,
            business_entity_id TEXT,`
                    : ""
            }
            notes TEXT,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
    `;
}

function plan(
    overrides: Partial<FinancialPlan> = {}
): FinancialPlan {
    return {
        id: "plan-1",
        name: "Retirement",
        planType: "ACCUMULATION",
        planCategory: "LONG_TERM_WEALTH",
        planSubcategory: "RETIREMENT",
        periodType: "MONTHLY",
        startDate: "2026-09-01",
        endDate: null,
        currencyId: "INR",
        targetAmount: 5000000,
        goalId: null,
        financeType: null,
        businessEntityId: null,
        notes: null,
        status: "ACTIVE",
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
        ...overrides,
    };
}

describe("FinancialPlanRepository", () => {
    beforeEach(() => {
        db = new DatabaseSync(":memory:");
        db.exec(schema());
    });

    afterEach(() => {
        db.close();
    });

    it("round-trips period_type and goal_id through create / getById", async () => {
        const repo = new FinancialPlanRepository();

        await repo.create(
            plan({
                id: "p-1",
                periodType: "QUARTERLY",
                goalId: "goal-42",
                endDate: "2027-01-01",
            })
        );

        const read = await repo.getById("p-1");

        expect(read).toMatchObject({
            id: "p-1",
            periodType: "QUARTERLY",
            goalId: "goal-42",
            endDate: "2027-01-01",
            planType: "ACCUMULATION",
        });
    });

    it("getAll returns non-deleted plans with camelCase columns", async () => {
        const repo = new FinancialPlanRepository();

        await repo.create(plan({ id: "p-1" }));
        await repo.create(
            plan({ id: "p-2", name: "Debt" })
        );
        await repo.delete("p-2");

        const all = await repo.getAll();

        expect(all.map(p => p.id)).toEqual(["p-1"]);
        expect(all[0].periodType).toBe("MONTHLY");
        expect(all[0].goalId).toBeNull();
    });

    it("update persists period_type and goal_id changes", async () => {
        const repo = new FinancialPlanRepository();

        await repo.create(plan({ id: "p-1" }));

        await repo.update({
            id: "p-1",
            name: "Retirement",
            planType: "PORTFOLIO_GROWTH",
            planCategory: "LONG_TERM_WEALTH",
            planSubcategory: "INVESTMENT_GROWTH",
            periodType: "YEARLY",
            startDate: "2026-09-01",
            endDate: null,
            currencyId: "INR",
            targetAmount: 9000000,
            goalId: "goal-7",
            financeType: "PERSONAL",
            businessEntityId: null,
            notes: null,
            status: "ACTIVE",
        });

        const read = await repo.getById("p-1");

        expect(read).toMatchObject({
            planType: "PORTFOLIO_GROWTH",
            periodType: "YEARLY",
            goalId: "goal-7",
            targetAmount: 9000000,
        });
    });
});

describe("FinancialPlanRepository - ownership (migration 058)", () => {
    afterEach(() => {
        db.close();
    });

    function updateRequest(overrides: Record<string, unknown> = {}) {
        return {
            id: "p-1",
            name: "Existing",
            planType: "ACCUMULATION" as const,
            planCategory: "CORE_PERSONAL_FINANCE",
            planSubcategory: "SAVINGS",
            periodType: "MONTHLY" as const,
            startDate: "2026-09-01",
            endDate: null,
            currencyId: "INR",
            targetAmount: 5000000,
            goalId: null,
            financeType: null,
            businessEntityId: null,
            notes: null,
            status: "ARCHIVED" as const,
            ...overrides,
        };
    }

    it("round-trips finance_type + business_entity_id", async () => {
        db = new DatabaseSync(":memory:");
        db.exec(schema());
        const repo = new FinancialPlanRepository();

        await repo.create(plan({ id: "p-b", financeType: "BUSINESS", businessEntityId: "ent-1" }));
        await repo.create(plan({ id: "p-p", financeType: "PERSONAL" }));

        expect(await repo.getById("p-b")).toMatchObject({ financeType: "BUSINESS", businessEntityId: "ent-1" });
        expect(await repo.getById("p-p")).toMatchObject({ financeType: "PERSONAL", businessEntityId: null });
    });

    it("setOwnership writes ONLY the two ownership columns", async () => {
        db = new DatabaseSync(":memory:");
        db.exec(schema());
        const repo = new FinancialPlanRepository();
        await repo.create(plan({ id: "p-1", goalId: "goal-9", targetAmount: 777, notes: "keep" }));
        const before = db.prepare("SELECT * FROM financial_plans WHERE id = 'p-1'").get() as Record<string, unknown>;

        await repo.setOwnership("p-1", { financeType: "BUSINESS", businessEntityId: "ent-1" });

        const after = db.prepare("SELECT * FROM financial_plans WHERE id = 'p-1'").get() as Record<string, unknown>;
        const changed = Object.keys(after).filter(key => after[key] !== before[key]).sort();
        expect(changed).toEqual(["business_entity_id", "finance_type", "updated_at"]);
    });

    it("on a database WITHOUT migration 058 every plan reads as Unclassified", async () => {
        db = new DatabaseSync(":memory:");
        db.exec(schema(false));
        db.exec(`INSERT INTO financial_plans (id, name, plan_type, start_date, currency_id, created_at, updated_at)
                 VALUES ('legacy', 'Legacy', 'DEBT_PAYOFF', '2026-12-11', 'INR', 'x', 'x')`);
        const repo = new FinancialPlanRepository();

        expect(await repo.hasOwnershipColumns()).toBe(false);
        const all = await repo.getAll();
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({ id: "legacy", financeType: null, businessEntityId: null });
    });

    it("without migration 058, ownership writes are refused but an Unclassified update (archive) still works", async () => {
        db = new DatabaseSync(":memory:");
        db.exec(schema(false));
        db.exec(`INSERT INTO financial_plans (id, name, plan_type, start_date, currency_id, target_amount, created_at, updated_at)
                 VALUES ('p-1', 'Existing', 'ACCUMULATION', '2026-09-01', 'INR', 5000000, 'x', 'x')`);
        const repo = new FinancialPlanRepository();

        await expect(repo.create(plan({ id: "new", financeType: "PERSONAL" }))).rejects.toThrow(/migration 058/);
        await expect(repo.setOwnership("p-1", { financeType: "PERSONAL", businessEntityId: null })).rejects.toThrow(
            /migration 058/
        );
        await expect(repo.update(updateRequest({ financeType: "PERSONAL" }))).rejects.toThrow(/migration 058/);

        await repo.update(updateRequest());
        expect(await repo.getById("p-1")).toMatchObject({ status: "ARCHIVED", financeType: null });
    });
});
