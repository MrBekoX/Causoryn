package p
import org.junit.jupiter.api.*
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.ValueSource

class KindsTest {
  @ParameterizedTest @ValueSource(ints = [1, 2]) fun p(i: Int) { Sut.work() }
  @RepeatedTest(2) fun r() { Sut.work() }
  @TestFactory fun f() = listOf(DynamicTest.dynamicTest("d") { Sut.work() })
}
