/**
 * Cyclomatic complexity from the decision points of a body, counted during the walk a language
 * support already makes (no second pass). Bodies nest: a lambda or a local function has its own
 * count and its decision points do not count for the enclosing body. A body that visits too many
 * nodes reports the cap instead of a number, so a hostile file cannot make the count expensive.
 */
import { MAX_COMPLEXITY_WORK, MAX_CYCLOMATIC } from "../limits.js";
import type { TreeCursorLike } from "../types.js";

/** Decision points per node type: a number, or a function that reads the cursor (for example, for `&&`). */
export type DecisionTable = Readonly<Record<string, number | ((cursor?: TreeCursorLike) => number)>>;

/** Settings of a counter. */
export interface CounterOptions {
  /** Most nodes one body may visit before its value is reported as the cap. */
  readonly maxWorkPerBody?: number;
}

interface Frame {
  readonly name: string;
  points: number;
  work: number;
}

/** Counts decision points per body name. */
export class CyclomaticCounter {
  private readonly stack: Frame[] = [];
  private readonly points = new Map<string, number>();
  private readonly capped = new Set<string>();
  private readonly maxWork: number;

  constructor(
    private readonly table: DecisionTable,
    options: CounterOptions = {},
  ) {
    this.maxWork = options.maxWorkPerBody ?? MAX_COMPLEXITY_WORK;
  }

  /** Starts a body; its decision points count for `name` until the matching `exit`. */
  enter(name: string): void {
    this.stack.push({ name, points: 0, work: 0 });
  }

  /** Ends the innermost body. */
  exit(): void {
    const frame = this.stack.pop();
    if (frame === undefined) return;
    if (frame.work > this.maxWork) this.capped.add(frame.name);
    this.points.set(frame.name, Math.min(MAX_CYCLOMATIC, (this.points.get(frame.name) ?? 0) + frame.points));
  }

  /** Counts one visited node of node type `type` for the innermost body; nodes outside a body are ignored. */
  visit(type: string, cursor?: TreeCursorLike): void {
    const frame = this.stack[this.stack.length - 1];
    if (frame === undefined) return;
    frame.work += 1;
    if (frame.work > this.maxWork || frame.points >= MAX_CYCLOMATIC) return;
    // Own keys only: the Kotlin grammar has a node type "constructor", which is also a property of every object.
    if (!Object.hasOwn(this.table, type)) return;
    const entry = this.table[type];
    if (entry === undefined) return;
    frame.points += typeof entry === "number" ? entry : entry(cursor);
  }

  /** `1 + decision points` of the body (all bodies of that name added), capped; `undefined` for an unknown name. */
  valueOf(name: string): number | undefined {
    const points = this.points.get(name);
    if (points === undefined) return undefined;
    if (this.capped.has(name)) return MAX_CYCLOMATIC;
    return Math.min(MAX_CYCLOMATIC, 1 + points);
  }
}
