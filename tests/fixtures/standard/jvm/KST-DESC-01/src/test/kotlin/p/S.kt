package p
import io.kotest.core.spec.style.*

class S : DescribeSpec({
  describe("calc") {
    it("adds") { }
    describe("nested") {
      it("deep") { }
    }
    context("ctx") { it("in ctx") { } }
  }
})
