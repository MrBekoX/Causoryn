package p
import io.kotest.core.spec.style.*

class S : StringSpec({
  "cfg".config(enabled = true) { }
})
