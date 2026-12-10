package p
import org.junit.jupiter.api.*

class ChildTest : BaseTest() {
  @Test fun own() { Sut.work() }
}
