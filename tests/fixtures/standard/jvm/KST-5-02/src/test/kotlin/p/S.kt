package p
import io.kotest.core.spec.style.*

class S : BehaviorSpec({
  given("g") { `when`("w") { then("t") { } } }
})
class D : DescribeSpec({
  describe("d") { it("i") { } }
})
