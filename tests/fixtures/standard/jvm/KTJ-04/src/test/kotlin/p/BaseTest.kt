package p
import org.junit.jupiter.api.*

open class BaseTest {
  @Test fun shared() { Sut.work() }
}
