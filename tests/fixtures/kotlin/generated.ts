/**
 * Deterministic Kotlin sources for the size and shape tests. Nothing here is committed as a large
 * file: the generators write the text in memory.
 *
 * The controllers sit inside an `object` on purpose: the pinned grammar parses a top-level declaration
 * with an annotation that has arguments (`@A(1) class C`) in time that grows with the square of the
 * number of such declarations in the file, which makes a dense synthetic file unusable as a size test.
 */

/** A source of at least `bytes` bytes made of independent blocks that use every fact class. */
export function generatedProject(bytes: number): string {
  const lines: string[] = [
    "package gen.big",
    "",
    "import io.kotest.core.spec.style.StringSpec",
    "import io.ktor.server.application.Application",
    "import io.ktor.server.routing.get",
    "import io.ktor.server.routing.routing",
    "import org.junit.jupiter.api.Test",
    "import org.springframework.web.bind.annotation.GetMapping",
    "import org.springframework.web.bind.annotation.RequestMapping",
    "import org.springframework.web.bind.annotation.RestController",
    "",
  ];
  let size = lines.join("\n").length;
  for (let index = 0; size < bytes; index += 1) {
    const next = index + 1;
    const block = [
      `interface Api${String(index)} {`,
      `    fun apply(value: Int): Int`,
      ``,
      `    fun twice(value: Int): Int {`,
      `        return apply(apply(value))`,
      `    }`,
      `}`,
      ``,
      `open class Base${String(index)} {`,
      `    protected fun shared(a: Int): Int {`,
      `        return if (a > 0) a else -a`,
      `    }`,
      `}`,
      ``,
      `object Web${String(index)} {`,
      `    @RestController`,
      `    @RequestMapping("/gen/${String(index)}")`,
      `    class Service${String(index)}(private val names: MutableList<String>) : Base${String(index)}(), Api${String(index)} {`,
      `        private var next: Web${String(next)}.Service${String(next)}? = null`,
      ``,
      `        constructor() : this(ArrayList())`,
      ``,
      `        override fun apply(value: Int): Int {`,
      `            var total = shared(value)`,
      `            for (i in 0 until value) {`,
      `                if (i % 2 == 0 || total > 50) {`,
      `                    total += i`,
      `                } else {`,
      `                    total -= 1`,
      `                }`,
      `            }`,
      `            when (value) {`,
      `                1 -> total++`,
      `                2 -> total--`,
      `                else -> total`,
      `            }`,
      `            try {`,
      `                total += next?.apply(total) ?: 0`,
      `            } catch (e: RuntimeException) {`,
      `                total = 0`,
      `            }`,
      `            return total`,
      `        }`,
      ``,
      `        @GetMapping("/items/{id}")`,
      `        fun item(id: Int): String = names[id]`,
      `    }`,
      ``,
      `}`,
      ``,
      `class Check${String(index)} {`,
      `    @Test`,
      `    fun applies() {`,
      `        Web${String(index)}.Service${String(index)}().apply(3)`,
      `    }`,
      ``,
      `    @Test`,
      `    fun items() {`,
      `        Web${String(index)}.Service${String(index)}().item(0)`,
      `    }`,
      `}`,
      ``,
      `class Spec${String(index)} : StringSpec({`,
      `    "adds" {`,
      `        Web${String(index)}.Service${String(index)}().apply(1)`,
      `    }`,
      `})`,
      ``,
      `fun Application.module${String(index)}() {`,
      `    routing {`,
      `        get("/k/${String(index)}") {`,
      `        }`,
      `    }`,
      `}`,
      ``,
    ].join("\n");
    lines.push(block);
    size += block.length + 1;
  }
  return `${lines.join("\n")}\n`;
}

/** A class with `count` repetitions of `piece` inside one function body. */
export function functionWith(count: number, piece: string, header = "fun f(a: Boolean, b: Int)"): string {
  return `class Big {\n    ${header} {\n${piece.repeat(count)}    }\n}\n`;
}

/** A class with `count` members produced by `member(index)`, one per line. */
export function classWith(count: number, member: (index: number) => string): string {
  const parts: string[] = ["class Wide {"];
  for (let index = 0; index < count; index += 1) parts.push(member(index));
  parts.push("}");
  return `${parts.join("\n")}\n`;
}
