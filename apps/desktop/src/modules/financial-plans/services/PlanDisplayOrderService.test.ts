import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real repository SQL on node:sqlite (same fake provider pattern as the
// other financial-plans repository tests).
let db: DatabaseSync;
let failNextExecute = false;

const fakeProvider = {
    async execute(sql: string, binds: unknown[] = []) {
        if (failNextExecute) {
            failNextExecute = false;
            throw new Error("database is locked");
        }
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

import { PlanDisplayOrderService } from "./PlanDisplayOrderService";
import { PERSONAL_ORDER_SECTION, businessOrderSection } from "./planDisplayOrder";

const SCHEMA = `
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, value_type TEXT NOT NULL DEFAULT 'STRING', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE financial_plans (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, plan_type TEXT NOT NULL, plan_category TEXT, plan_subcategory TEXT,
        period_type TEXT NOT NULL DEFAULT 'MONTHLY', start_date TEXT NOT NULL, end_date TEXT, currency_id TEXT NOT NULL,
        target_amount REAL, goal_id TEXT, finance_type TEXT, business_entity_id TEXT, notes TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    );
`;

function insertPlan(id: string, financeType: string | null, entity: string | null, extra: { status?: string; deleted?: boolean } = {}) {
    db.prepare(
        `INSERT INTO financial_plans (id, name, plan_type, start_date, currency_id, target_amount, goal_id, finance_type, business_entity_id, status, created_at, updated_at, deleted_at)
         VALUES (?, ?, 'ACCUMULATION', '2026-01-01', 'INR', 1000, 'goal-1', ?, ?, ?, 'c', 'u', ?)`
    ).run(id, `Plan ${id}`, financeType, entity, extra.status ?? "ACTIVE", extra.deleted ? "2026-01-02" : null);
}

const plansSnapshot = () => JSON.stringify(db.prepare("SELECT * FROM financial_plans ORDER BY id").all());
const setting = (key: string) => db.prepare("SELECT value, value_type AS type FROM app_settings WHERE key = ?").get(key) as { value: string; type: string } | undefined;

describe("PlanDisplayOrderService", () => {
    beforeEach(() => {
        db = new DatabaseSync(":memory:");
        db.exec(SCHEMA);
        db.prepare("INSERT INTO app_settings (key, value) VALUES ('general.default_currency', 'INR')").run();
        insertPlan("p1", "PERSONAL", null);
        insertPlan("p2", "PERSONAL", null);
        insertPlan("p3", "PERSONAL", null, { status: "ARCHIVED" });
        insertPlan("pdel", "PERSONAL", null, { deleted: true });
        insertPlan("n1", "BUSINESS", "ent-n");
        insertPlan("n2", "BUSINESS", "ent-n");
        insertPlan("k1", "BUSINESS", "ent-k");
        insertPlan("k2", "BUSINESS", "ent-k");
        insertPlan("u1", null, null);
        failNextExecute = false;
    });
    afterEach(() => db.close());

    it("saves a Personal order (archived included, soft-deleted excluded) and reads it back", async () => {
        const service = new PlanDisplayOrderService();
        await service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p3", "p2", "p1"]);
        expect(setting("financial_plans.display_order.personal")).toEqual({ value: '["p3","p2","p1"]', type: "JSON" });
        expect((await service.getAll()).get(PERSONAL_ORDER_SECTION)).toEqual(["p3", "p2", "p1"]);
    });

    it("keeps Personal and each entity's order independent", async () => {
        const service = new PlanDisplayOrderService();
        await service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p2", "p1", "p3"]);
        await service.saveSectionOrder(businessOrderSection("ent-k"), ["k2", "k1"]);
        await service.saveSectionOrder(businessOrderSection("ent-n"), ["n2", "n1"]);
        await service.saveSectionOrder(businessOrderSection("ent-n"), ["n1", "n2"]);
        const all = await service.getAll();
        expect(all.get(PERSONAL_ORDER_SECTION)).toEqual(["p2", "p1", "p3"]);
        expect(all.get("BUSINESS:ent-k")).toEqual(["k2", "k1"]);
        expect(all.get("BUSINESS:ent-n")).toEqual(["n1", "n2"]);
        expect(all.size).toBe(3);
        expect(setting("general.default_currency")?.value).toBe("INR");
    });

    it("never writes a plan row (ownership, goal links, status untouched)", async () => {
        const before = plansSnapshot();
        const service = new PlanDisplayOrderService();
        await service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p3", "p1", "p2"]);
        await service.saveSectionOrder(businessOrderSection("ent-n"), ["n2", "n1"]);
        expect(plansSnapshot()).toBe(before);
    });

    it("refuses cross-entity, cross-section, Unclassified and partial orders without writing anything", async () => {
        const service = new PlanDisplayOrderService();
        await expect(service.saveSectionOrder(businessOrderSection("ent-n"), ["n1", "n2", "k1"])).rejects.toThrow(/own section/);
        await expect(service.saveSectionOrder(businessOrderSection("ent-n"), ["n1", "p1"])).rejects.toThrow(/own section/);
        await expect(service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p1", "p2", "p3", "u1"])).rejects.toThrow(/own section/);
        await expect(service.saveSectionOrder("UNCLASSIFIED", ["u1"])).rejects.toThrow(/Unclassified/);
        await expect(service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p2", "p1"])).rejects.toThrow(/changed/);
        await expect(service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p1", "p2", "p3", "pdel"])).rejects.toThrow(/own section/);
        expect(db.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key LIKE 'financial_plans.%'").get()).toEqual({ n: 0 });
    });

    it("a failed save leaves the previous order intact (single atomic write)", async () => {
        const service = new PlanDisplayOrderService();
        await service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p1", "p2", "p3"]);
        failNextExecute = true;
        await expect(service.saveSectionOrder(PERSONAL_ORDER_SECTION, ["p3", "p2", "p1"])).rejects.toThrow(/locked/);
        expect((await service.getAll()).get(PERSONAL_ORDER_SECTION)).toEqual(["p1", "p2", "p3"]);
    });

    it("ignores unrelated and corrupt settings when loading", async () => {
        db.prepare("INSERT INTO app_settings (key, value) VALUES ('financial_plans.display_order.personal', 'oops')").run();
        db.prepare("INSERT INTO app_settings (key, value) VALUES ('financial_plans.display_orderX', '[\"a\"]')").run();
        const all = await new PlanDisplayOrderService().getAll();
        expect([...all.entries()]).toEqual([[PERSONAL_ORDER_SECTION, []]]);
    });
});
