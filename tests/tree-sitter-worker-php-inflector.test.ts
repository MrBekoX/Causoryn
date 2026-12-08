/**
 * The name of the parameter of a resource route is the English singular of the resource name (`Route::resource('photos', ...)` registers `photos/{photo}`): laravel/framework 13
 * `Illuminate\Support\Str::singular`, which is the Doctrine inflector with the English rules. `fixtures/php/inflector-singular.json` holds what `Str::singular` printed for each word
 * with php 8.3 and laravel/framework 13.45.0; the worker's own copy of the rules gives the same word for every one of them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { singular } from "../adapters/jvm-php/src/worker/php/inflector.js";

const CASES = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "php", "inflector-singular.json"), "utf8")) as Record<string, string>;

describe("the English singular of a resource name is the one of Str::singular", () => {
  it("has the words of the table: regular, irregular and uninflected", () => {
    expect(Object.keys(CASES).length).toBeGreaterThan(150);
  });

  it.each(Object.entries(CASES))("%s", (word, expected) => {
    expect(singular(word)).toBe(expected);
  });
});
