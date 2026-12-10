package p
import io.kotest.core.spec.style.*

class S : FunSpec({
  xtest("off") { }
  xcontext("offctx") { test("inside") { } }
})
