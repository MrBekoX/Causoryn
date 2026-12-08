package p
import io.kotest.core.spec.style.*

class S : FunSpec({
  test("top") { }
  context("outer") {
    test("a") { }
    context("inner") {
      test("b") { }
    }
  }
})
