import { describe, expect, it } from "vitest";

import { affinityKey, testAffinityBase } from "../src/test-naming.js";

/**
 * WP8 / A5 (G6): test-file naming heuristic per language convention.
 * `testAffinityBase` maps a test file path to the subject base name or null;
 * `affinityKey` makes the comparison with changed names case/separator-insensitive.
 */

describe("testAffinityBase — recognised conventions", () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    // [description, path, expected base]
    ["JS .test marker", "src/orders/OrdersService.test.ts", "OrdersService"],
    ["JS .spec marker", "src/orders/orders.spec.js", "orders"],
    ["JS .tests marker", "tests/orders.tests.tsx", "orders"],
    ["C# Tests suffix", "tests/OrdersServiceTests.cs", "OrdersService"],
    ["C#/Java Test suffix", "src/test/java/OrdersServiceTest.java", "OrdersService"],
    ["Spec suffix", "spec/OrdersServiceSpec.kt", "OrdersService"],
    ["Python test_ prefix", "tests/test_orders.py", "orders"],
    ["Python test_ prefix, snake subject", "tests/test_orders_service.py", "orders_service"],
    ["Python _test suffix", "tests/orders_test.py", "orders"],
    ["Python nested path", "pkg/sub/tests/test_billing.py", "billing"],
    ["Go _test.go", "internal/orders/orders_test.go", "orders"],
    ["Go _test.go snake subject", "pkg/order_items_test.go", "order_items"],
    ["Rust tests/ integration file", "tests/orders.rs", "orders"],
    ["Rust crate member tests/ dir", "crates/billing/tests/invoice.rs", "invoice"],
    ["Rust tests/ with _test marker", "tests/orders_test.rs", "orders"],
    ["Rust tests/<crate>/main.rs", "tests/orders/main.rs", "orders"],
    ["Windows separators", "tests\\test_orders.py", "orders"],
  ];
  for (const [description, path, expected] of cases) {
    it(`${description}: ${path} -> ${expected}`, () => {
      expect(testAffinityBase(path)).toBe(expected);
    });
  }
});

describe("testAffinityBase — false positives are not test files", () => {
  const negatives: readonly string[] = [
    "src/latest.py",
    "src/contest.go",
    "src/attestation.rs",
    "src/Latest.cs",
    "src/Contest.java",
    "src/orders.py",
    "src/orders.go",
    "src/orders.rs",
    "src/orders_service.py",
    "tests/contest.py",
    "src/test.py",
    "src/test_.py",
    "src/_test.py",
    "pkg/_test.go",
    "pkg/orders.go",
    "pkg/test_orders.go",
    "src/main.rs",
    "tests/common/mod.rs",
    "tests/orders/helpers.rs",
    "tests/mod.rs",
    "conftest.py",
    "src/Test.cs",
    "src/.test.ts",
    "src/orders_test.ts",
  ];
  for (const path of negatives) {
    it(`${path} is not a test-affinity file`, () => {
      expect(testAffinityBase(path)).toBeNull();
    });
  }
});

describe("affinityKey — case and separator insensitive comparison key", () => {
  it("makes snake_case, kebab-case, camelCase and PascalCase of one name equal", () => {
    const key = affinityKey("OrdersService");
    expect(affinityKey("orders_service")).toBe(key);
    expect(affinityKey("orders-service")).toBe(key);
    expect(affinityKey("ordersService")).toBe(key);
    expect(affinityKey("ORDERSSERVICE")).toBe(key);
  });
  it("keeps different names different", () => {
    expect(affinityKey("orders")).not.toBe(affinityKey("order"));
    expect(affinityKey("orders_items")).not.toBe(affinityKey("orders"));
  });
  it("is empty only for names made of separators", () => {
    expect(affinityKey("_-_")).toBe("");
  });
});
