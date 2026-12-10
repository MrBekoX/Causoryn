/**
 * Deterministic generator of the PHP golden workload: about 1 MB of realistic application source
 * spread over many files (interfaces, traits, enums, classes with promoted properties, typed
 * receivers, control flow, PHPUnit test classes, Laravel route files and Symfony controllers). Nothing
 * here uses randomness or a clock, so the facts of the workload are the same on every run and every
 * platform and can be pinned by a test. The files are generated in memory and never committed.
 */

export interface GeneratedFile {
  readonly path: string;
  readonly content: string;
}

/** One module of the application: interface, trait, enum, base class, service and a free function. */
function moduleSource(index: number): string {
  const ns = `App\\Mod${index}`;
  const previous = index === 0 ? undefined : `App\\Mod${index - 1}`;
  const imports = previous === undefined ? "" : `use ${previous}\\Service${index - 1} as Previous;\nuse function ${previous}\\helper${index - 1};\n`;
  const methods: string[] = [];
  for (let method = 0; method < 12; method += 1) {
    methods.push(`
    /**
     * Step ${method} of service ${index}.
     */
    public function step${method}(int $a, ?Helper${index} $extra = null): int
    {
        $total = $a;
        if ($a > ${method} && $a < ${method + 100}) {
            $total += $this->helper->help($a);
        } elseif ($a === 0) {
            $total = $this->mix($a);
        } else {
            $total -= self::tally($a);
        }
        foreach ([1, 2, 3] as $k) {
            $total += $this->repo->save($k) ?? 0;
        }
        $fn = fn ($x) => $x * ${method + 1};
        $total = $extra?->help($total) ?? $fn($total);
        return $total > 0 ? $total : -$total;
    }`);
  }
  return `<?php

declare(strict_types=1);

namespace ${ns};

${imports}use Psr\\Log\\LoggerInterface;

interface Contract${index}
{
    public function step0(int $a, ?Helper${index} $extra = null): int;
}

trait Mixin${index}
{
    public function mix(int $x): int
    {
        return $x + ${index};
    }
}

enum Level${index}: int implements \\JsonSerializable
{
    case Low = 1;
    case High = 2;

    public function label(): string
    {
        return match ($this) {
            self::Low => 'low',
            self::High => 'high',
        };
    }

    public function jsonSerialize(): mixed
    {
        return $this->label();
    }
}

class Repo${index}
{
    public function save(int $k): int
    {
        return $k;
    }
}

class Helper${index}
{
    public function help(int $a): int
    {
        return $a % 7 === 0 ? 0 : $a;
    }
}

abstract class Base${index}
{
    abstract protected function name(): string;

    public function describe(): string
    {
        return static::class . ':' . $this->name();
    }
}

final class Service${index} extends Base${index} implements Contract${index}
{
    use Mixin${index};

    private Helper${index} $helper;

    public function __construct(private Repo${index} $repo, Helper${index} $helper, private ?LoggerInterface $logger = null)
    {
        $this->helper = $helper;
    }

    protected function name(): string
    {
        return 'service${index}';
    }

    public static function tally(int $a): int
    {
        return $a <= 1 ? 1 : $a + self::tally($a - 1);
    }
${methods.join("\n")}
}

function helper${index}(int $a): int
{
    $service = new Service${index}(new Repo${index}(), new Helper${index}());
    return $service->step0($a) + Service${index}::tally($a)${previous === undefined ? "" : ` + helper${index - 1}($a)`};
}
`;
}

function testSource(index: number): string {
  const tests: string[] = [];
  for (let test = 0; test < 6; test += 1) {
    tests.push(`
    public function testStep${test}(): void
    {
        $service = new Service${index}(new Repo${index}(), new Helper${index}());
        $this->assertSame(${test}, $service->step${test}(${test}));
    }`);
  }
  return `<?php

declare(strict_types=1);

namespace Tests\\Mod${index};

use App\\Mod${index}\\Helper${index};
use App\\Mod${index}\\Repo${index};
use App\\Mod${index}\\Service${index};
use PHPUnit\\Framework\\Attributes\\Test;
use PHPUnit\\Framework\\TestCase;

final class Service${index}Test extends TestCase
{
    protected function setUp(): void
    {
        parent::setUp();
    }
${tests.join("\n")}

    #[Test]
    public function tallyGrows(): void
    {
        $this->assertSame(1, Service${index}::tally(1));
    }
}
`;
}

function routesSource(first: number, last: number): string {
  const lines: string[] = [];
  for (let index = first; index <= last; index += 1) {
    lines.push(`Route::get('/mod${index}/run', [Service${index}::class, 'step0'])->name('mod${index}.run');`);
    lines.push(`Route::post('/mod${index}/save', 'App\\Mod${index}\\Service${index}@step1');`);
    lines.push(`Route::get('/mod${index}/closure', fn () => 'ok');`);
  }
  const imports: string[] = [];
  for (let index = first; index <= last; index += 1) imports.push(`use App\\Mod${index}\\Service${index};`);
  return `<?php

use Illuminate\\Support\\Facades\\Route;
${imports.join("\n")}

${lines.join("\n")}

Route::prefix('admin')->group(function () {
    Route::get('/panel', fn () => 'panel');
});
`;
}

function bootstrapSource(routeFiles: readonly string[]): string {
  return `<?php

use Illuminate\\Foundation\\Application;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(web: [${routeFiles.map((file) => `__DIR__.'/../${file}'`).join(", ")}])
    ->create();
`;
}

function controllerSource(index: number): string {
  return `<?php

namespace App\\Controller;

use Symfony\\Component\\Routing\\Attribute\\Route;

#[Route('/c${index}')]
class Controller${index}
{
    #[Route('/list', methods: ['GET'])]
    public function list(): array
    {
        return [];
    }

    #[Route('/item/{id}', methods: ['GET', 'POST'])]
    public function item(int $id): int
    {
        return $id;
    }
}
`;
}

/** Files of the workload until their total size reaches `targetBytes` (the last module may overshoot slightly). */
export function buildGolden(targetBytes = 1_000_000): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const routeFiles: string[] = [];
  let bytes = 0;
  const add = (file: GeneratedFile): void => {
    files.push(file);
    bytes += Buffer.byteLength(file.content, "utf8");
  };
  for (let index = 0; bytes < targetBytes; index += 1) {
    add({ path: `src/Mod${index}/Service${index}.php`, content: moduleSource(index) });
    add({ path: `tests/Mod${index}/Service${index}Test.php`, content: testSource(index) });
    add({ path: `src/Controller/Controller${index}.php`, content: controllerSource(index) });
    if (index % 10 === 9) {
      routeFiles.push(`routes/web${index}.php`);
      add({ path: `routes/web${index}.php`, content: routesSource(index - 9, index) });
    }
  }
  // The code that loads the routes files, as the application has it: `routes/web<N>.php` get no prefix.
  files.push({ path: "bootstrap/app.php", content: bootstrapSource(routeFiles) });
  return files;
}
