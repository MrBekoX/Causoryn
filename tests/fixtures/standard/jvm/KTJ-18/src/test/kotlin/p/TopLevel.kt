package p
import org.junit.jupiter.api.*

@Test fun top() { Sut.work() }
class Other {
  @Test fun inClass() { Sut.work() }
}
