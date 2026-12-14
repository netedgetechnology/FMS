import type { PlanFinanceType } from "../types";

// ---------------------------------------------------------------------
// Finance Type / Business Entity form rules - pure, unit-testable.
// ---------------------------------------------------------------------

export interface PlanEntityOptionSource {
    id: string;
    name: string;
    isActive: boolean;
}

export interface PlanEntityOption {
    id: string;
    label: string;
    inactive: boolean;
}

/**
 * The Business Entity choices: every ACTIVE entity (loaded dynamically,
 * nothing hardcoded), by name. The entity already saved on the plan is
 * kept as a choice even if it has since been deactivated - labelled
 * "(inactive)" - so opening Edit never silently drops it.
 */
export function planBusinessEntityOptions(
    entities: readonly PlanEntityOptionSource[],
    savedEntityId?: string | null
): PlanEntityOption[] {
    const options = entities
        .filter(entity => entity.isActive || entity.id === savedEntityId)
        .map(entity => ({
            id: entity.id,
            label: entity.isActive ? entity.name : `${entity.name} (inactive)`,
            inactive: !entity.isActive,
        }));

    return options.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The Business Entity after the user changes Finance Type. ANY change
 * clears it: Business -> Personal must not silently retain the entity,
 * and Personal -> Business must make the user pick one explicitly.
 * Re-selecting the same type keeps the current choice.
 */
export function businessEntityAfterFinanceTypeChange(
    previous: PlanFinanceType | "",
    next: PlanFinanceType | "",
    currentEntityId: string
): string {
    if (previous === next) {
        return next === "BUSINESS" ? currentEntityId : "";
    }
    return "";
}
