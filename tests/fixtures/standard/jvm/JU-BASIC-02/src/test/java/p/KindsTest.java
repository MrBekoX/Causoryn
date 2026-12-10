package p;
import java.util.stream.Stream;
import org.junit.jupiter.api.*;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

public class KindsTest {
  @ParameterizedTest @ValueSource(ints = {1, 2}) void param(int i) { Sut.work(); }
  @RepeatedTest(3) void repeated() { Sut.work(); }
  @TestFactory Stream<DynamicTest> factory() { return Stream.of(DynamicTest.dynamicTest("d", () -> Sut.work())); }
  @TestTemplate void template() { Sut.work(); }
}
