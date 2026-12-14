import {
    Area,
    AreaChart,
    CartesianGrid,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "recharts";

import { Card } from "@/components/ui/card";
import { useMoneyFormatter } from "@/core/formatting";

import {
    DashboardService,
    type CashFlowPoint,
} from "../../services";
import { PeriodSelect } from "../common/PeriodSelect";
import { useCardPeriod } from "./cardPeriod";

interface CashFlowCardProps {
    data: CashFlowPoint[];    /** The main Dashboard range's data is still loading. */
    loading?: boolean;
    /** Changes whenever the main Dashboard range changes. */
    rangeKey?: string;
}

export function CashFlowCard({
    data,
    loading = false,
    rangeKey = "",
}: CashFlowCardProps) {
    const formatMoney = useMoneyFormatter();

    // Follows the main Dashboard range unless this card's own period
    // filter overrides it (see cardPeriod.ts).
    const {
        period,
        setPeriod,
        data: series,
        loading: periodLoading,
    } = useCardPeriod<CashFlowPoint>({
        dashboardData: data,
        dashboardLoading: loading,
        rangeKey,
        fetchPeriod: range =>
            new DashboardService().getCashFlow(range),
    });

    const formatAxisMoney = (value: number) => {
        if (value === 0) {
            return formatMoney(0);
        }

        const formatted = formatMoney(value / 1000);

        return `${formatted}k`;
    };
    return (
        <Card
            className="h-full rounded-[20px] bg-white p-6 shadow-sm"
            aria-busy={periodLoading}
            data-testid="cash-flow-card"
        >

            <div className="flex items-start justify-between">

                <div>

                    <h2 className="text-card-title text-slate-900">
                        Cash Flow Overview
                    </h2>

                    <div className="mt-5 flex items-center gap-7">

                        <div className="flex items-center gap-2">

                            <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />

                            <span className="text-secondary text-slate-600">
                                Income
                            </span>

                        </div>

                        <div className="flex items-center gap-2">

                            <span className="h-2.5 w-2.5 rounded-full bg-red-500" />

                            <span className="text-secondary text-slate-600">
                                Expenses
                            </span>

                        </div>

                    </div>

                </div>

                <PeriodSelect
                    value={period}
                    onChange={setPeriod}
                    triggerClassName="flex h-10 items-center gap-2 rounded-lg border border-slate-200 bg-white px-5 text-body font-medium text-slate-700"
                />

            </div>

            {/* Dimmed while a new range loads - never shown as current. */}
            <div
                className={`mt-8 h-[215px] transition-opacity ${
                    periodLoading ? "opacity-40" : ""
                }`}
            >

                <ResponsiveContainer
                    width="100%"
                    height="100%"
                >

                    <AreaChart
                        data={series}
                        margin={{
                            top: 12,
                            left: -8,
                            right: 6,
                            bottom: 0,
                        }}
                    >

                        <defs>

                            <linearGradient
                                id="incomeFill"
                                x1="0"
                                y1="0"
                                x2="0"
                                y2="1"
                            >
                                <stop
                                    offset="0%"
                                    stopColor="#22C55E"
                                    stopOpacity={0.08}
                                />
                                <stop
                                    offset="100%"
                                    stopColor="#22C55E"
                                    stopOpacity={0}
                                />
                            </linearGradient>

                            <linearGradient
                                id="expenseFill"
                                x1="0"
                                y1="0"
                                x2="0"
                                y2="1"
                            >
                                <stop
                                    offset="0%"
                                    stopColor="#EF4444"
                                    stopOpacity={0.08}
                                />
                                <stop
                                    offset="100%"
                                    stopColor="#EF4444"
                                    stopOpacity={0}
                                />
                            </linearGradient>

                        </defs>

                        <CartesianGrid
                            stroke="#F1F5F9"
                            strokeDasharray="4 4"
                            vertical={false}
                        />

                        <XAxis
                            dataKey="day"
                            axisLine={false}
                            tickLine={false}
                            tickMargin={14}
                            tick={{
                                fill: "#94A3B8",
                                fontSize: 11,
                            }}
                        />

                        <YAxis
                            domain={[0, "auto"]}
                            axisLine={false}
                            tickLine={false}
                            tickMargin={12}
                            width={44}
                            tickFormatter={formatAxisMoney}
                            tick={{
                                fill: "#CBD5E1",
                                fontSize: 11,
                            }}
                        />

                        <Tooltip
                            cursor={{
                                stroke: "#E2E8F0",
                                strokeDasharray: "4 4",
                            }}
                            contentStyle={{
                                border: "1px solid #E2E8F0",
                                borderRadius: 12,
                                boxShadow:
                                    "0 12px 30px rgba(15,23,42,.08)",
                                background: "#FFFFFF",
                            }}
                            formatter={(value) => formatMoney(Number(value ?? 0))}
                        />

                        <Area
                            type="monotone"
                            dataKey="income"
                            stroke="#22C55E"
                            strokeWidth={2.5}
                            fill="url(#incomeFill)"
                            dot={false}
                            activeDot={{
                                r: 4,
                                stroke: "#22C55E",
                                strokeWidth: 2,
                                fill: "#FFFFFF",
                            }}
                        />

                        <Area
                            type="monotone"
                            dataKey="expense"
                            stroke="#EF4444"
                            strokeWidth={2.5}
                            fill="url(#expenseFill)"
                            dot={false}
                            activeDot={{
                                r: 4,
                                stroke: "#EF4444",
                                strokeWidth: 2,
                                fill: "#FFFFFF",
                            }}
                        />

                    </AreaChart>

                </ResponsiveContainer>

            </div>

        </Card>
    );
}










