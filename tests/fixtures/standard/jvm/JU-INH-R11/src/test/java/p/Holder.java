package p;
import org.junit.jupiter.api.*;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import java.util.stream.*;

public class Holder {
  private static class Priv {
    @Test void tP() { Sut.work(); }
    @RepeatedTest(2) void rP() { Sut.work(); }
    @ParameterizedTest @ValueSource(ints = {1}) void pzP(int i) { Sut.work(); }
    @TestFactory Stream<DynamicTest> fP() { Sut.work(); return Stream.of(DynamicTest.dynamicTest("x", () -> {})); }
  }
  class Inn {
    @Test void tI() { Sut.work(); }
    @RepeatedTest(2) void rI() { Sut.work(); }
    @ParameterizedTest @ValueSource(ints = {1}) void pzI(int i) { Sut.work(); }
    @TestFactory Stream<DynamicTest> fI() { Sut.work(); return Stream.of(DynamicTest.dynamicTest("x", () -> {})); }
  }
  @Nested class Nes {
    @Test void tN() { Sut.work(); }
    @RepeatedTest(2) void rN() { Sut.work(); }
    @ParameterizedTest @ValueSource(ints = {1}) void pzN(int i) { Sut.work(); }
    @TestFactory Stream<DynamicTest> fN() { Sut.work(); return Stream.of(DynamicTest.dynamicTest("x", () -> {})); }
  }
  static class Stat {
    @Test void tS() { Sut.work(); }
    @RepeatedTest(2) void rS() { Sut.work(); }
    @ParameterizedTest @ValueSource(ints = {1}) void pzS(int i) { Sut.work(); }
    @TestFactory Stream<DynamicTest> fS() { Sut.work(); return Stream.of(DynamicTest.dynamicTest("x", () -> {})); }
  }
}
