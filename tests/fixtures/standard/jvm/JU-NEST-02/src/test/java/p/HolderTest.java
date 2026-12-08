package p;
import org.junit.jupiter.api.*;

public class HolderTest {
  static class Inner {
    @Test void t() { Sut.work(); }
  }
}
