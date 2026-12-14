import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { confirmationOptions } from "../components/EditBudgetDialog";

// ---------------------------------------------------------------------
// Phase B1 - structural guards (source scans).
// ---------------------------------------------------------------------

const appRoot = process.cwd();

function files(dir: string, pattern: RegExp): string[] {
    return readdirSync(join(appRoot, dir)).flatMap(name => {
        const path = join(dir, name);

        if (statSync(join(appRoot, path)).isDirectory()) {
            return files(path, pattern);
        }

        return pattern.test(name) ? [path.replace(/\\/g, "/")] : [];
    });
}

// Each file is read once (scans are slow on Windows while other work runs).
const cache = new Map<string, string>();
const read = (path: string) => {
    let text = cache.get(path);

    if (text === undefined) {
        text = readFileSync(join(appRoot, path), "utf8");
        cache.set(path, text);
    }

    return text;
};

const SCAN_TIMEOUT = 60_000;
const production = (path: string) => !/\.test\.tsx?$|\.testutil\.ts$/.test(path);

describe("B1 guards - every history write is one atomic Rust command", () => {
    it("only budgetHistoryAtomic.ts invokes apply_budget_change_atomic", () => {
        const callers = files("src", /\.tsx?$/)
            .filter(production)
            .filter(path => read(path).includes("apply_budget_change_atomic"));

        expect(callers).toEqual(["src/modules/budgets/repositories/budgetHistoryAtomic.ts"]);
    }, SCAN_TIMEOUT);

    it("no TypeScript code writes the history tables", () => {
        const writers = files("src", /\.tsx?$/)
            .filter(production)
            .filter(path =>
                /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+budget_(changes|versions)/i.test(read(path))
            );

        // Migration 057's one-time backfill is the only exception.
        expect(writers).toEqual(["src/core/database/migrations/057_budget_history.ts"]);
    }, SCAN_TIMEOUT);

    it("the budgets module never uses a JS-managed transaction", () => {
        const users = files("src/modules/budgets", /\.tsx?$/)
            .filter(production)
            .filter(path => /beginTransaction\s*\(|\bBEGIN\b/.test(read(path)));

        expect(users).toEqual([]);
    }, SCAN_TIMEOUT);

    it("the Rust command is registered", () => {
        expect(read("src-tauri/src/lib.rs")).toContain("budget_history::apply_budget_change_atomic");
    }, SCAN_TIMEOUT);
});

describe("B1 guards - unrelated modules are untouched", () => {
    it("Financial Plans, Financial Goals and Transactions never read budget history", () => {
        const readers = ["src/modules/financial-plans", "src/modules/financial-goals", "src/modules/transactions"]
            .flatMap(dir => files(dir, /\.tsx?$/))
            .filter(path => /budgetVersions|budgetChangePlanner|BudgetHistory|budget_versions|budget_changes/.test(read(path)));

        expect(readers.map(path => relative(appRoot, path))).toEqual([]);
    }, SCAN_TIMEOUT);
});

describe("B1 - Edit Budget confirmations map onto the request options", () => {
    it("passes only the confirmations that were given", () => {
        expect(
            confirmationOptions({ historical: true, rename: false, customCorrection: true })
        ).toEqual({ confirmHistoricalChange: true, confirmCustomCorrection: true });
        expect(confirmationOptions({})).toEqual({});
    });
});
