import { ShoppingBag } from "lucide-react";

import {
    Pie,
    PieChart,
    ResponsiveContainer,
} from "recharts";

import { Card } from "@/components/ui/card";
import { useMoneyFormatter } from "@/core/formatting";

import {
    DashboardService,
    type ExpenseBreakdownItem,
} from "../../services";
import { PeriodSelect } from "../common/PeriodSelect";
import { useCardPeriod } from "./cardPeriod";
import { buildExpenseSegments } from "./expenseSegments";

interface ExpenseBreakdownCardProps {
    data: ExpenseBreakdownItem[];    /** The main Dashboard range's data is still loading. */
    loading?: boolean;
    /** Changes whenever the main Dashboard range changes. */
    rangeKey?: string;
}

export function ExpenseBreakdownCard({
    data,
    loading = false,
    rangeKey = "",
}: ExpenseBreakdownCardProps) {
    const formatMoney = useMoneyFormatter();

    // Follows the main Dashboard range unless this card's own period
    // filter overrides it (see cardPeriod.ts).
    const {
        period,
        setPeriod,
        data: items,
        loading: periodLoading,
    } = useCardPeriod<ExpenseBreakdownItem>({
        dashboardData: data,
        dashboardLoading: loading,
        rangeKey,
        fetchPeriod: range =>
            new DashboardService().getExpenseBreakdown(range),
    });

    /*
     * Single source of truth for category colours. The donut reads
     * `fill` straight off this array and the legend below renders the
     * same array, so a segment's colour always matches its legend
     * swatch — for any number of categories.
     */
    const displayData = buildExpenseSegments(items);

    // Computed from the raw items (not displayData) so the real total
    // still shows correctly even when every expense is "Others" and
    // displayData is therefore empty.
    const total = items.reduce(
        (sum, item) => sum + item.value,
        0,
    );

    return (
        <Card
            className={`h-full rounded-[20px] border border-slate-200/80 bg-white p-4 shadow-[0_4px_20px_rgba(15,23,42,0.05)] transition-opacity ${
                periodLoading ? "opacity-60" : ""
            }`}
            aria-busy={periodLoading}
            data-testid="expense-breakdown-card"
        >

            <div className="flex items-start justify-between">

                <div>
                    <h2 className="text-[20px] font-semibold text-slate-900">
                        Expense Breakdown
                    </h2>
                </div>

                <PeriodSelect
                    value={period}
                    onChange={setPeriod}
                    triggerClassName="flex h-9 items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700"
                />

            </div>

            {periodLoading && items.length === 0 ? (

                <div className="flex flex-1 select-none items-center justify-center py-10 text-[13px] text-slate-500">
                    Loading…
                </div>

            ) : displayData.length === 0 ? (

                <div className="flex flex-1 select-none flex-col items-center justify-center gap-1 text-center">

                    <ShoppingBag
                        className="h-6 w-6 text-slate-300"
                        aria-hidden="true"
                    />

                    <div className="mt-2 text-[13px] font-semibold text-slate-700">
                        No categorized expenses
                    </div>

                    <div className="max-w-[220px] text-[12px] text-slate-500">
                        Categorize your transactions to see your top spending categories.
                    </div>

                    <div className="mt-3 text-[11px] font-medium text-slate-500">
                        Total
                    </div>

                    <div className="text-[14px] font-bold leading-tight text-slate-900 tabular-nums">
                        {formatMoney(total)}
                    </div>

                </div>

            ) : (

                <div className="mt-4 grid grid-cols-[150px_1fr] items-center gap-3">

                    <div className="flex flex-col items-center">

                        <div className="h-[150px] w-[150px]">

                            <ResponsiveContainer
                                width="100%"
                                height="100%"
                            >

                                <PieChart>

                                    <Pie
                                        data={displayData}
                                        dataKey="value"
                                        nameKey="name"
                                        outerRadius={64}
                                        stroke="white"
                                        strokeWidth={2}
                                        minAngle={4}
                                        isAnimationActive={false}
                                    />

                                </PieChart>

                            </ResponsiveContainer>

                        </div>

                        <div className="mt-3 text-center">

                            <div className="text-[11px] font-medium text-slate-500">
                                Total
                            </div>

                            <div className="text-[14px] font-bold leading-tight text-slate-900 tabular-nums">
                                {formatMoney(total)}
                            </div>

                        </div>

                    </div>

                    <div className="flex min-w-0 flex-col justify-center space-y-1.5">

                        {displayData.map((item, index) => {

                            const percent =
                                total > 0
                                    ? Math.round(
                                          (item.value / total) * 100,
                                      )
                                    : 0;

                            return (
                                <div
                                    key={`${item.name}-${index}`}
                                    className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2"
                                >

                                    <span
                                        className="h-2.5 w-2.5 rounded-full"
                                        style={{
                                            background: item.fill,
                                        }}
                                    />

                                    <span className="truncate text-[13px] font-medium text-slate-700">
                                        {item.name}
                                    </span>

                                    <span className="flex items-baseline justify-end gap-2 whitespace-nowrap text-[13px]">

                                        <span className="text-slate-400">
                                            {percent}%
                                        </span>

                                        <span className="font-semibold text-slate-900 tabular-nums">
                                            {formatMoney(item.value)}
                                        </span>

                                    </span>

                                </div>
                            );

                        })}

                    </div>

                </div>

            )}

        </Card>
    );
}





