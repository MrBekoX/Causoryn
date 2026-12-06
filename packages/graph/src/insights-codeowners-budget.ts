/**
 * Step budget of the CODEOWNERS matcher. Every unit of matching work is charged here,
 * so one call stays bounded however hostile the rule file or the path list is. A step is
 * a rough unit of real work (a few nanoseconds of glob comparison; larger fixed costs such
 * as visiting a rule are charged as several steps by the matcher).
 */

/** Thrown when matching used more steps than the budget allows. */
export class CodeownersBudgetExceeded extends Error {
  constructor() {
    super("The CODEOWNERS matching step budget was exhausted.");
    this.name = "CodeownersBudgetExceeded";
  }
}

export interface MatchBudget {
  remaining: number;
}

export function createMatchBudget(steps: number): MatchBudget {
  return { remaining: steps };
}

/** Charges `steps` to the budget; throws `CodeownersBudgetExceeded` when it runs out. */
export function spendMatchBudget(budget: MatchBudget, steps: number): void {
  budget.remaining -= steps;
  if (budget.remaining < 0) throw new CodeownersBudgetExceeded();
}
