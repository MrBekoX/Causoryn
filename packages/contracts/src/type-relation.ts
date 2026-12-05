/**
 * Leaf vocabulary shared by every per-format type comparator (no imports, so
 * `type-compat.ts` and the `type-compat-*.ts` modules never form a cycle).
 *
 * A comparator answers one question about a changed type: how does the value
 * set of the TARGET type relate to the BASE type?
 *
 * - `equal`        — same type after normalisation (case, whitespace, aliases)
 * - `widening`     — target accepts every base value (base is a subset)
 * - `narrowing`    — target values are a subset of base values
 * - `incompatible` — neither contains the other / different wire or family
 * - `undecidable`  — the format cannot prove either way (reported as unknown)
 */

export type TypeRelation = "equal" | "widening" | "narrowing" | "incompatible" | "undecidable";

export interface TypeComparison {
  readonly relation: TypeRelation;
  /** Short deterministic explanation; empty for `equal`. */
  readonly reason: string;
}

export const EQUAL_TYPES: TypeComparison = { relation: "equal", reason: "" };

export function widening(reason: string): TypeComparison {
  return { relation: "widening", reason };
}

export function narrowing(reason: string): TypeComparison {
  return { relation: "narrowing", reason };
}

export function incompatible(reason: string): TypeComparison {
  return { relation: "incompatible", reason };
}

export function undecidable(reason: string): TypeComparison {
  return { relation: "undecidable", reason };
}
