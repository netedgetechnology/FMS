import { FinancialPlanRepository } from "../repositories/FinancialPlanRepository";
import { PlanDisplayOrderRepository } from "../repositories/PlanDisplayOrderRepository";

import {
    parseSavedPlanOrder,
    planOrderSettingKey,
    sectionFromSettingKey,
    validateSectionOrder,
    type PlanOrderSection,
} from "./planDisplayOrder";

/**
 * Loads and saves the manual Financial Plan display order. Saving
 * re-reads the plans from the database and refuses any order that is not
 * exactly the section's current plans - so a plan can never be placed in
 * another entity's or the Personal section, and a stale / partial list is
 * never stored. Never writes a plan row.
 */
export class PlanDisplayOrderService {
    private readonly repository = new PlanDisplayOrderRepository();

    private readonly planRepository = new FinancialPlanRepository();

    async getAll(): Promise<Map<PlanOrderSection, string[]>> {
        const rows = await this.repository.getAll();
        const orders = new Map<PlanOrderSection, string[]>();
        for (const row of rows) {
            const section = sectionFromSettingKey(row.key);
            if (section) orders.set(section, parseSavedPlanOrder(row.value));
        }
        return orders;
    }

    async saveSectionOrder(
        section: PlanOrderSection,
        orderedIds: readonly string[]
    ): Promise<void> {
        const plans = await this.planRepository.getAll();
        const problem = validateSectionOrder(section, orderedIds, plans);
        if (problem) {
            throw new Error(problem);
        }
        await this.repository.save(planOrderSettingKey(section), orderedIds);
    }
}
