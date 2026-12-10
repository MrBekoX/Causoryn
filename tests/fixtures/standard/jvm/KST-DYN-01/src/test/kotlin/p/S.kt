package p
import io.kotest.core.spec.style.*

class S : FunSpec({
  for (i in 1..2) {
    test("t$i") { }
  }
})
