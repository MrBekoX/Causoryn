package p
import io.kotest.core.spec.style.*

class S : DescribeSpec({
  describe("d") {
    it("cfg").config(enabled = true) { }
  }
})
