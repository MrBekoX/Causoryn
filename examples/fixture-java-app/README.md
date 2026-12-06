# fixture-java-app

A small Spring controller with a JUnit 5 test, for the Java analyzer of the bundled tree-sitter
worker (`adapters/jvm-php`, protocol in
[`native/tree-sitter-worker/PROTOCOL.md`](../../native/tree-sitter-worker/PROTOCOL.md)). It is a
read-only source bag, not a buildable Maven project: nothing is compiled or executed, and
Spring and JUnit do not have to be installed (their imports are used as a name table).

| File | Content |
|---|---|
| `pom.xml` | Maven manifest; gives the `Package` layer its name (`fixture-java-app`) |
| `src/main/java/shop/orders/OrdersController.java` | `@RestController` + `@RequestMapping("/orders")` with `@GetMapping` and `@PostMapping("/create")` |
| `src/main/java/shop/orders/OrdersService.java` | `create` (calls the same-class `validate`, then the store) and `list` |
| `src/main/java/shop/orders/OrderStore.java` | the `OrderStore` interface |
| `src/main/java/shop/orders/OrderRepository.java` | `implements OrderStore` |
| `src/test/java/shop/orders/OrdersServiceTest.java` | two `@Test` methods (`framework: junit5`) |

## Expected facts

- Routes: `GET /orders` and `POST /orders/create`, each with a `verified` `ROUTES_TO` to the
  controller method (the Spring imports prove the annotations).
- Calls: `OrdersService.create -> validate` is `verified`; calls through a typed field or
  parameter (`store.save`, `service.create`) are `heuristic`; `item.isBlank` and
  `new IllegalArgumentException` are `unresolved` (`UnknownExternal`).
- `OrderRepository -> OrderStore` is a `verified` `IMPLEMENTS` edge.
- Tests: both test methods are `Test` nodes with `TESTS` edges to `OrdersService.create` and
  `OrdersService.list`.
- `validate` has `cyclomatic` 3 (`if`, `||`).

Acceptance test: `packages/indexing/test/index-service-multilang-jvm-php.test.ts`
(`npx vitest run <file>`).
