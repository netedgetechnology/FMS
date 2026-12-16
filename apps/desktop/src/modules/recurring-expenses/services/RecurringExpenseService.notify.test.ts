import { describe, expect, it, vi } from "vitest";

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: { getInstance: () => ({}) },
}));

vi.mock("@tauri-apps/api/core", () => ({
    invoke: () => {
        throw new Error("The Rust command is not available in unit tests.");
    },
}));

import type { RecurringExpenseOperation } from "../repositories/recurringExpenseAtomic";

import { RecurringExpenseService } from "./RecurringExpenseService";

// ---------------------------------------------------------------------
// Phase 5 - every user change (incl. link / unlink) asks for a
// notification check; automatic cycle generation does not (no feedback
// loop from the check's own generation step); a refused change does not.
// ---------------------------------------------------------------------

function serviceWith(apply: (op: RecurringExpenseOperation) => Promise<unknown>) {
    const changed: string[] = [];
    const service = new RecurringExpenseService({
        apply: apply as never,
        onChanged: kind => changed.push(kind),
        newId: () => "id-1",
        today: () => "2027-01-10",
    });
    return { service, changed };
}

const ok = async () => ({ insertedOccurrences: 0, supersededOccurrences: 0, stale: false });

describe("change notifications", () => {
    it("link and unlink request a check", async () => {
        const { service, changed } = serviceWith(ok);

        await service.linkTransaction("occ-1", "t-1");
        await service.unlinkTransaction("l-1");
        await service.skipOccurrence("occ-1");
        await service.unskipOccurrence("occ-1");

        expect(changed).toEqual(["LINK_TRANSACTION", "UNLINK_TRANSACTION", "SKIP_OCCURRENCE", "UNSKIP_OCCURRENCE"]);
    });

    it("generation never does; a refused change never does", async () => {
        const generationOnly = serviceWith(ok);
        await (generationOnly.service as unknown as { apply: (op: RecurringExpenseOperation) => Promise<unknown> }).apply({
            kind: "GENERATE_OCCURRENCES",
            expenseId: "re-1",
            expectedLastSequence: null,
            occurrences: [],
        });
        expect(generationOnly.changed).toEqual([]);

        const refusing = serviceWith(async () => {
            throw new Error("refused");
        });
        await expect(refusing.service.linkTransaction("occ-1", "t-1")).rejects.toThrow("refused");
        expect(refusing.changed).toEqual([]);
    });
});
