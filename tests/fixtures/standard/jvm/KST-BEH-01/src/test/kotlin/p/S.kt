package p
import io.kotest.core.spec.style.*

class S : BehaviorSpec({
  given("g") {
    `when`("w") {
      then("t1") { }
      and("a") { then("t2") { } }
    }
  }
})
