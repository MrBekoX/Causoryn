package p
import io.kotest.core.spec.style.*

class Helper {
  fun test(name: String, body: () -> Unit) { }
  init { test("not a test") { } }
}
class Real : FunSpec({ test("real") { } })
