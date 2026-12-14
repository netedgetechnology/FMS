import { toISODateString } from "@/core/formatting";
import { AccountService } from "@/modules/accounts/services";
import { BusinessEntityService } from "@/modules/business-entities/services";
import { CurrencyService } from "@/modules/currencies/services/CurrencyService";
import { FinancialPlanService } from "@/modules/financial-plans/services/FinancialPlanService";
import { PlanActualsService } from "@/modules/financial-plans/services/PlanActualsService";
import type { PlanCalcResult } from "@/modules/financial-plans/services/planActuals";
import type { FinancialPlan } from "@/modules/financial-plans/types";
import { LoanPaymentScheduleRepository } from "@/modules/loans/repositories/LoanPaymentScheduleRepository";
import { LoanService } from "@/modules/loans/services/LoanService";
import { OverdraftService } from "@/modules/loans/services/OverdraftService";
import type { OverdraftPosition } from "@/modules/loans/services/overdraftPosition";
import { isOverdraft, type Loan, type LoanPaymentSchedule } from "@/modules/loans/types";

import type { Currency } from "@/modules/currencies/types";

import type { FinancialCommitmentsInput } from "./financialCommitments";

// ---------------------------------------------------------------------
// Read-only loader for the Dashboard's Financial Commitments Overview.
// Every figure comes from an existing service or repository (no new
// query over financial tables, nothing written). The period is applied
// afterwards by the pure engine, so changing it does not reload.
// ---------------------------------------------------------------------

export interface FinancialCommitmentsData {
    input: FinancialCommitmentsInput;
    loans: Loan[];
    plans: FinancialPlan[];
    currencies: Currency[];
}

export class FinancialCommitmentsService {
    async load(defaultCurrencyCode: string): Promise<FinancialCommitmentsData> {
        const today = toISODateString(new Date());

        const [loans, plans, accounts, entities, currencies] = await Promise.all([
            new LoanService().getAll(),
            new FinancialPlanService().getAll(),
            new AccountService().getAll(),
            new BusinessEntityService().getAll(),
            new CurrencyService().getAll(),
        ]);

        const activeLoans = loans.filter(loan => loan.status === "ACTIVE");
        const scheduleRepository = new LoanPaymentScheduleRepository();
        const overdraftService = new OverdraftService();

        const schedulesByLoanId = new Map<string, LoanPaymentSchedule[]>();
        const overdraftPositions = new Map<string, OverdraftPosition | null>();

        for (const loan of activeLoans) {
            if (isOverdraft(loan)) {
                try {
                    overdraftPositions.set(loan.id, await overdraftService.getPosition(loan));
                } catch (error) {
                    // Shown as "unavailable", never as a zero balance.
                    console.error("Failed to derive overdraft position:", error);
                    overdraftPositions.set(loan.id, null);
                }
            } else {
                schedulesByLoanId.set(loan.id, await scheduleRepository.getAllByLoanId(loan.id));
            }
        }

        const expensePlans = plans.filter(
            plan => plan.planType === "EXPENSE_PLAN" && plan.status === "ACTIVE"
        );

        const planResults = new Map<string, PlanCalcResult>();

        // A plan's entity is its own explicit ownership (finance_type +
        // business_entity_id, on the plan rows above) - never its components.
        if (expensePlans.length > 0) {
            try {
                const results = await new PlanActualsService().getAllPlanActuals(today);
                for (const result of results) planResults.set(result.planId, result);
            } catch (error) {
                // Plans then show "Unavailable" rather than invented actuals.
                console.error("Failed to calculate plan actuals:", error);
            }
        }

        const scopeCurrency = currencies.find(
            currency => currency.code === defaultCurrencyCode || currency.id === defaultCurrencyCode
        );

        return {
            loans,
            plans,
            currencies,
            input: {
                today,
                scopeCurrencyId: scopeCurrency?.id ?? null,
                loans,
                schedulesByLoanId,
                overdraftPositions,
                plans,
                planResults,
                accountEntityById: new Map(accounts.map(account => [account.id, account.businessEntityId ?? null])),
                entityNameById: new Map(entities.map(entity => [entity.id, entity.name])),
            },
        };
    }
}
