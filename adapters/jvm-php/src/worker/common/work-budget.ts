/**
 * The work budget of one request. Every walk whose length the input controls (the classes that enclose a declaration, the supertype and trait graphs, the owners
 * of a member type, the local classes of a file, the classifiers a name may stand for) pays for its steps here. The budget counts steps, never time, so the same request
 * is cut at the same place on every machine. Once it is spent every walk stops where it is and answers "unknown" in its own terms (an open graph, a binding that
 * is not known, no member), and the call ladder reports each later call as `heuristic` with one fixed reason: an answer that a cut walk gave is never `verified`.
 *
 * The budget is shared by all questions of the request (the trait questions of `TraitUsers` included). A step is one type, one declaration or one entry that a walk looks
 * at; a walk that sorts or looks a key up for each step pays for that work too (`charge(steps)` takes the number of steps).
 */

/**
 * Steps one request may take. The goldens and the real corpora use a small part of it (the share is pinned by the work-budget test), and an input that makes the walks
 * longer than that stops, in a few seconds, instead of holding the worker for minutes.
 */
export const MAX_REQUEST_WORK = 1_000_000;

/** The one reason every call that was answered after the budget was spent has. */
export const BUDGET_REASON = "the analysis of this request used up its work budget, so this call was not looked up; it may reach any declaration of the name";

/** The one message of the diagnostic that announces it (once per request). */
export const BUDGET_DIAGNOSTIC = "the work budget of this request was spent: every call that was resolved after that point is reported as heuristic and was not looked up";

export class WorkBudget {
  private used = 0;
  private over = false;

  constructor(private readonly limit: number = MAX_REQUEST_WORK) {}

  /** Takes `steps` from the budget; false once the budget is spent (it stays spent). */
  charge(steps = 1): boolean {
    if (this.over) return false;
    this.used += steps;
    if (this.used > this.limit) this.over = true;
    return !this.over;
  }

  /** True once a charge passed the limit. */
  get spent(): boolean {
    return this.over;
  }

  /** The steps charged so far. */
  get steps(): number {
    return this.used;
  }
}
