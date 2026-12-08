package p
import io.kotest.core.spec.style.*

class S : ShouldSpec({
  should("top") { }
  context("c") {
    should("inner") { }
  }
})
