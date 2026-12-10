package p
import io.kotest.core.spec.style.*

class S : FunSpec() {
  init {
    test("in init") { }
    context("c") { test("t") { } }
  }
}
