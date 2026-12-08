package p
import io.kotest.core.spec.style.*

class S : DescribeSpec({
  describe("d") {
    xit("skipped") { }
    xdescribe("sd") { it("never") { } }
  }
})
