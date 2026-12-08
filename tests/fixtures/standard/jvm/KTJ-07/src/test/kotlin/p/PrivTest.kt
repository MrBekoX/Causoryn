package p
import org.junit.jupiter.api.*

class PrivTest {
  @Test private fun p() { Sut.work() }
  @Test fun ok() { Sut.work() }
}
