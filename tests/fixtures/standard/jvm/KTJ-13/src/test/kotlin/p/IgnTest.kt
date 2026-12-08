package p
import kotlin.test.*

class IgnTest {
  @BeforeTest fun setup() { }
  @Ignore @Test fun off() { Sut.work() }
  @Test fun on() { Sut.work() }
}
