/**
 * Deterministic Java sources for the size and shape tests. Nothing here is committed as a large
 * file: the generators write the text in memory.
 */

/** A source of at least `bytes` bytes made of independent classes that use every fact class. */
export function generatedProject(bytes: number): string {
  const lines: string[] = [
    "package gen.big;",
    "import java.util.List;",
    "import java.util.ArrayList;",
    "import org.junit.jupiter.api.Test;",
    "import org.springframework.web.bind.annotation.GetMapping;",
    "import org.springframework.web.bind.annotation.RequestMapping;",
    "import org.springframework.web.bind.annotation.RestController;",
    "",
  ];
  let size = lines.join("\n").length;
  for (let index = 0; size < bytes; index += 1) {
    const next = index + 1;
    const block = [
      `/**`,
      ` * Service ${String(index)} of the generated project. The text of this comment is as long as the`,
      ` * documentation of a typical production class, and it mentions @Test, @GetMapping and new Foo()`,
      ` * without declaring any of them.`,
      ` */`,
      `interface Api${String(index)} { int apply(int value); default int twice(int value) { return apply(apply(value)); } }`,
      `class Base${String(index)} { protected int shared(int a) { return a > 0 ? a : -a; } }`,
      `@RestController @RequestMapping("/gen/${String(index)}")`,
      `class Service${String(index)} extends Base${String(index)} implements Api${String(index)} {`,
      `  private final List<String> names = new ArrayList<>();`,
      `  private Service${String(next)} next;`,
      `  Service${String(index)}() { this(1); }`,
      `  Service${String(index)}(int seed) { super(); names.add("seed"); }`,
      `  public int apply(int value) {`,
      `    int total = shared(value);`,
      `    for (int i = 0; i < value && total < 100; i++) { if (i % 2 == 0 || total > 50) { total += i; } else { total -= 1; } }`,
      `    switch (value) { case 1: total++; break; case 2: total--; break; default: break; }`,
      `    try { total += next == null ? 0 : next.apply(total); } catch (RuntimeException e) { total = 0; }`,
      `    long checksum = 17L; String label = "service-" + total + "-" + value; int[] window = new int[value + 4];`,
      `    for (int slot = 0; slot < window.length; slot++) { window[slot] = (slot * 31 + total) % 97; checksum = checksum * 31 + window[slot]; }`,
      `    label = label.trim().toLowerCase() + checksum; total = label.length() + (int) (checksum % 13);`,
      `    return total;`,
      `  }`,
      `  @GetMapping("/items/{id}") public String item(int id) { return names.get(id); }`,
      `  private long mix(long seed, int rounds) {`,
      `    long state = seed ^ 0x9E3779B97F4A7C15L; long carry = 0L; int step = 0;`,
      `    while (step < rounds) { state = (state << 7) ^ (state >>> 3) ^ step; carry += state & 0xFFL; step += 1; }`,
      `    long folded = state + carry * 31L + rounds; folded ^= folded >>> 33; folded *= 0xFF51AFD7ED558CCDL;`,
      `    return folded ^ (folded >>> 29);`,
      `  }`,
      `  private String render(int[] cells, String separator) {`,
      `    StringBuilder out = new StringBuilder(); int width = cells.length; int index = 0;`,
      `    while (index < width) { out.append(cells[index]); out.append(separator); index += 1; }`,
      `    String text = out.toString(); int length = text.length(); String tail = length > 8 ? text.substring(length - 8) : text;`,
      `    return tail + width + length;`,
      `  }`,
      `  private double blend(double left, double right, double weight) {`,
      `    double mixed = left * (1.0 - weight) + right * weight; double spread = Math.abs(left - right) / 2.0;`,
      `    double clamped = Math.max(Math.min(mixed, 1.0e6), -1.0e6); double scaled = clamped * 0.5 + spread * 0.25;`,
      `    return scaled + (left > right ? 0.125 : 0.0625);`,
      `  }`,
      `}`,
      ...(index % 3 === 0
        ? [
            `class Check${String(index)} {`,
            `  @Test void applies() { new Service${String(index)}().apply(3); }`,
            `  @Test void items() { new Service${String(index)}().item(0); }`,
            `}`,
          ]
        : []),
      "",
    ].join("\n");
    lines.push(block);
    size += block.length + 1;
  }
  return `${lines.join("\n")}\n`;
}

/** A class with `count` repetitions of `piece` inside one method body. */
export function methodWith(count: number, piece: string, header = "void f(boolean a, int[] arr)"): string {
  return `class Big { ${header} {${piece.repeat(count)}} }\n`;
}

/** A class with `count` members produced by `member(index)`. */
export function classWith(count: number, member: (index: number) => string): string {
  const parts: string[] = ["class Wide {"];
  for (let index = 0; index < count; index += 1) parts.push(member(index));
  parts.push("}");
  return `${parts.join("\n")}\n`;
}

/** A controller with `count` annotated methods and `count` imports. */
export function annotatedWithImports(count: number): string {
  const imports = Array.from({ length: count }, (_, index) => `import a.b.T${String(index)};`).join("\n");
  const methods = Array.from({ length: count }, (_, index) => `  @Test @GetMapping("/p${String(index)}") void m${String(index)}() {}`).join("\n");
  return `package p;\n${imports}\n@RestController class Big {\n${methods}\n}\n`;
}
