/**
 * The project root of a Pest file, read from the request. Pest names the class of a test file from the path below the directory that holds `vendor/` (`bin/pest`: `$rootPath =
 * dirname($autoloadPath, 2)`), and loads `tests/Pest.php` from that directory, so a `tests/Pest.php` of the request tells where a root is: the nearest directory above the file (the workspace
 * root counts) that holds `tests/Pest.php` is read as the root of the file, and the name is built below it (`Modules/Blog/tests/Feature/PostTest.php` of a project whose root holds
 * `tests/Pest.php` is `P\Modules\Blog\tests\Feature\PostTest`; `backend/tests/Feature/PostTest.php` of `backend/tests/Pest.php` is `P\Tests\Feature\PostTest`). That is a name that is read, not a
 * name that is proven: a sub-project with a `vendor/` of its own and no `tests/Pest.php` has another root, so a test that is not in the `tests` directory of the workspace root stays
 * `heuristic` (`pest.ts`, and the CONTAINS edge of the test, `common/php-pest-doubt.ts`). A file with no such ancestor keeps the name that `pest.ts` gave it; and when the request holds a
 * `tests/Pest.php` of another directory but none of the workspace root, the project that the tests of the workspace root's `tests` directory belong to is not known either: they are `heuristic`.
 */
import type { OutlineFile } from "../types.js";
import { pestClass } from "./pest.js";

const PEST_FILE = /(?:^|\/)tests\/Pest\.php$/u;
const SUFFIX = "/tests/Pest.php";

/** The directories of the request that hold `tests/Pest.php`: `""` for the workspace root. */
function rootsOf(outlines: readonly OutlineFile[]): ReadonlySet<string> {
  const found = new Set<string>();
  for (const outline of outlines) {
    if (PEST_FILE.test(outline.path)) found.add(outline.path === "tests/Pest.php" ? "" : outline.path.slice(0, outline.path.length - SUFFIX.length));
  }
  return found;
}

/** The nearest directory above `file` that is a root (`undefined` for none). */
function nearest(file: string, roots: ReadonlySet<string>): string | undefined {
  const segments = file.split("/");
  for (let count = segments.length - 1; count >= 0; count -= 1) {
    const dir = segments.slice(0, count).join("/");
    if (roots.has(dir)) return dir;
  }
  return undefined;
}

/** The outlines with the Pest tests named below the project root that the request shows; the same array when no file of the request is a `tests/Pest.php`. */
export function placePestRoots(outlines: OutlineFile[]): OutlineFile[] {
  const roots = rootsOf(outlines);
  if (roots.size === 0) return outlines;
  return outlines.map((outline) => {
    if (!outline.tests.some((test) => test.framework === "pest")) return outline;
    const root = nearest(outline.path, roots);
    if (root === undefined) {
      // No `tests/Pest.php` above the file, and one elsewhere: the file may belong to another project than the one that holds the Pest files.
      return { ...outline, tests: outline.tests.map((test) => (test.framework === "pest" && test.classification === "verified" ? { ...test, classification: "heuristic" as const } : test)) };
    }
    const owner = pestClass(root === "" ? outline.path : outline.path.slice(root.length + 1));
    if (owner === undefined) return outline;
    return { ...outline, tests: outline.tests.map((test) => (test.framework === "pest" ? { ...test, qualifiedName: `${owner}.${test.name}` } : test)) };
  });
}
