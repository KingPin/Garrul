/**
 * Per-tick resource budget shared across all scheduled passes in src/index.ts.
 *
 * Tracks outbound HTTP fetches (bounded below Workers Free's 50 subrequests
 * per invocation) and D1 queries separately so a busy tick defers overflow
 * cleanly to the next cron run rather than hitting platform caps mid-send.
 */
export const DEFAULT_CRON_MAX_FETCHES = 40;
export const DEFAULT_CRON_MAX_D1_QUERIES = 45;

export type BudgetCost = {
	fetches?: number;
	queries?: number;
};

export class CronBudget {
	readonly maxFetches: number;
	readonly maxQueries: number;
	fetchesUsed = 0;
	queriesUsed = 0;

	constructor(opts: { maxFetches?: number; maxQueries?: number } = {}) {
		this.maxFetches = opts.maxFetches ?? DEFAULT_CRON_MAX_FETCHES;
		this.maxQueries = opts.maxQueries ?? DEFAULT_CRON_MAX_D1_QUERIES;
	}

	get remainingFetches(): number {
		return Math.max(0, this.maxFetches - this.fetchesUsed);
	}

	get remainingQueries(): number {
		return Math.max(0, this.maxQueries - this.queriesUsed);
	}

	canSpend(cost: BudgetCost): boolean {
		const f = cost.fetches ?? 0;
		const q = cost.queries ?? 0;
		return (
			this.fetchesUsed + f <= this.maxFetches &&
			this.queriesUsed + q <= this.maxQueries
		);
	}

	tryReserve(cost: BudgetCost): boolean {
		if (!this.canSpend(cost)) return false;
		this.record(cost);
		return true;
	}

	record(cost: BudgetCost): void {
		this.fetchesUsed += cost.fetches ?? 0;
		this.queriesUsed += cost.queries ?? 0;
	}
}
