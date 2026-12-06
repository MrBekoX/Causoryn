import type { z } from "zod";

/**
 * Library results are readonly; the data a handler builds is typed against its output
 * schema without the mutability, so a field that drifts from the schema fails to compile.
 */
export type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export type DataOf<Schema extends z.ZodType> = DeepReadonly<z.infer<Schema>>;
