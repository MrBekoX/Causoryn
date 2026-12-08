package p
import org.junit.jupiter.api.*

class ATest {
  @Test fun a() { Sut.work() }
  @Test fun b() = Sut.work()
}
