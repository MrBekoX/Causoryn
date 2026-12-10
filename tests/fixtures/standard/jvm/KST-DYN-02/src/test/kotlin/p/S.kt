package p
import io.kotest.core.spec.style.*

class S : FunSpec({
  listOf("a", "b").forEach { name ->
    test(name) { }
  }
})
