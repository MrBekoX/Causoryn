package p
import org.junit.jupiter.api.*

class OuterTest {
  @Test fun top() { Sut.work() }
  @Nested inner class Inner {
    @Test fun mid() { Sut.work() }
  }
}
