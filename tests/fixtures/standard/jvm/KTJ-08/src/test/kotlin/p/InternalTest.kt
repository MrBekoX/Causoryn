package p
import org.junit.jupiter.api.*

class InternalTest {
  @Test internal fun i() { Sut.work() }
}
