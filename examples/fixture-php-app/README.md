# fixture-php-app

A small Laravel-style application with a PHPUnit test, for the PHP analyzer of the bundled
tree-sitter worker (`adapters/jvm-php`, protocol in
[`native/tree-sitter-worker/PROTOCOL.md`](../../native/tree-sitter-worker/PROTOCOL.md)). It is a
read-only source bag, not an installable Composer project: nothing is executed, and Laravel and
PHPUnit do not have to be installed.

| File | Content |
|---|---|
| `composer.json` | gives the `Package` layer its name (`shop/fixture-php-app`) |
| `bootstrap/app.php` | the stock Laravel 11+ application file: `Application::configure()->withRouting(web: ...)` loads `routes/web.php` |
| `routes/web.php` | `Route::get` / `Route::post` with `[OrdersController::class, 'index']` handlers, one `Route::prefix('admin')->group(...)`, and a closure route `/health` |
| `app/Http/Controllers/OrdersController.php` | `index` and `store` |
| `app/Services/OrdersService.php` | promoted constructor parameter, `create` (same-class `validate`, then the repository) and `list` |
| `app/Repositories/OrderRepository.php` | `save` and `all` |
| `tests/Unit/OrdersServiceTest.php` | two `test*` methods of a `PHPUnit\Framework\TestCase` subclass |

## Expected facts

- Routes: `GET /orders`, `POST /orders` and `GET /admin/orders` each have a `verified`
  `ROUTES_TO` to the controller method (the `use` statement proves the `Route` facade, and
  `bootstrap/app.php` shows how the file is loaded; without it the routes are `heuristic`). `GET /health`
  is an `Endpoint` without `ROUTES_TO` (inline closure) and one warning.
- Calls: `OrdersService.create -> validate` is `verified`; calls through the promoted, typed
  property (`$this->repository->save`) and the typed controller property are `heuristic`.
- Tests: both `test*` methods are `Test` nodes (`framework: phpunit`). The local variable
  `$service = new OrdersService(...)` is not type-inferred, so `$service->create` is
  `unresolved`; the `new` expressions give `verified` calls.
- `validate` has `cyclomatic` 3 (`if`, `||`).

Acceptance test: `packages/indexing/test/index-service-multilang-jvm-php.test.ts`
(`npx vitest run <file>`).
