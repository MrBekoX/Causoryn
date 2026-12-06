# fixture-kotlin-app

A small Ktor module with a Kotest spec, for the Kotlin analyzer of the bundled tree-sitter worker
(`adapters/jvm-php`, protocol in
[`native/tree-sitter-worker/PROTOCOL.md`](../../native/tree-sitter-worker/PROTOCOL.md)). It is a
read-only source bag, not a buildable Gradle project: nothing is compiled or executed, and Ktor
and Kotest do not have to be installed.

| File | Content |
|---|---|
| `settings.gradle.kts` | gives the `Package` layer its name (`fixture-kotlin-app`) |
| `build.gradle.kts` | a Gradle build script: a manifest, not Kotlin source, so it never becomes a Kotlin `File` node |
| `src/main/kotlin/shop/orders/OrdersRoutes.kt` | `routing { route("/orders") { get { } post("/create") { } } get("/health") { } }` |
| `src/main/kotlin/shop/orders/OrdersService.kt` | `create` (same-class `validate`, then the store) and `list` |
| `src/main/kotlin/shop/orders/OrderStore.kt` | the `OrderStore` interface |
| `src/main/kotlin/shop/orders/OrderRepository.kt` | `: OrderStore` |
| `src/test/kotlin/shop/orders/OrdersServiceTest.kt` | a Kotest `FunSpec` with a `test` and a `context { test }` |

## Expected facts

- Routes: `GET /orders`, `POST /orders/create` and `GET /health` become `Endpoint` nodes, but
  none has a `ROUTES_TO` edge: a Ktor handler is an inline lambda. The worker says so in one
  warning per route, and the contract layer treats the routes as unproven registrations.
- Tests: the two Kotest tests are `Test` nodes named `OrdersServiceTest.create stores the item`
  and `OrdersServiceTest.listing > list returns what was created` (`framework: kotest`), with
  `TESTS` edges to the service.
- `OrderRepository -> OrderStore` is a `verified` `IMPLEMENTS` edge; the spec's `FunSpec`
  supertype is outside the request, so it is a `heuristic` edge to an `UnknownExternal`.
- Calls on values without a written type (`items.add`, `item.isNotBlank`) are `unresolved`.

Acceptance test: `packages/indexing/test/index-service-multilang-jvm-php.test.ts`
(`npx vitest run <file>`).
