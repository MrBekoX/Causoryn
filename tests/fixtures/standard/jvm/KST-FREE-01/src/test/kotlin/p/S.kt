package p
import io.kotest.core.spec.style.*

class S : FreeSpec({
  "outer" - {
    "inner" - {
      "leaf" { }
    }
    "leaf2" { }
  }
})
