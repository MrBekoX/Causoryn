package p;
import org.junit.jupiter.api.*;

abstract class BaseOuterTest {
  @Nested class InMemory { @Test void own() { Sut.work(); } }
}
