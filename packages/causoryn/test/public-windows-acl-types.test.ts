/**
 * The Windows ACL types in the published `causoryn` declarations must be declared inside
 * `packages/causoryn` (the `@causoryn/workspace` package is private and not on npm), yet stay
 * the same shape as the single-source implementation in `@causoryn/workspace/security`.
 *
 * The `expectTypeOf` checks run during `npm run typecheck` (tsconfig.typecheck.json includes
 * packages/*\/test); a drift in either copy is a compile error there.
 */
import { describe, expect, expectTypeOf, it } from "vitest";

import type * as Workspace from "@causoryn/workspace/security";

import type * as Published from "../src/types.js";

describe("published Windows ACL types (packages/causoryn/src/types.ts)", () => {
  it("match the @causoryn/workspace/security types exactly", () => {
    expectTypeOf<Published.WindowsAclRule>().toEqualTypeOf<Workspace.WindowsAclRule>();
    expectTypeOf<Published.WindowsAclMethod>().toEqualTypeOf<Workspace.WindowsAclMethod>();
    expectTypeOf<Published.WindowsAclTarget>().toEqualTypeOf<Workspace.WindowsAclTarget>();
    expectTypeOf<Published.WindowsAclPathResult>().toEqualTypeOf<Workspace.WindowsAclPathResult>();
    expectTypeOf<Published.WindowsAclInspection>().toEqualTypeOf<Workspace.WindowsAclInspection>();
    expect(true).toBe(true);
  });
});
