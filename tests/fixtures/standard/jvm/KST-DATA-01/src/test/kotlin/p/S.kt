package p
import io.kotest.core.spec.style.*
import io.kotest.datatest.withData

class S : FunSpec({
  withData("x", "y") { }
})
