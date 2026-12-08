package p
import io.kotest.core.spec.style.*

class S : FunSpec({
  test("conf").config(invocations = 2) { }
})
