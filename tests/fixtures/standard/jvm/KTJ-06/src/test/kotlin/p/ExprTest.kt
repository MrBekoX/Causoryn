package p
import org.junit.jupiter.api.*

class ExprTest {
  private fun count(): Int = 1
  @Test fun returnsValue() = count()
  @Test fun ok() { Sut.work() }
}
