package p
import io.kotest.core.spec.style.*

abstract class BaseSpec : FunSpec() {
  init { test("shared") { } }
}
