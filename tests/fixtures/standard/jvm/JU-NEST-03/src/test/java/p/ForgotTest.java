package p;
import org.junit.jupiter.api.*;

public class ForgotTest {
  @Test void top() { Sut.work(); }
  class Inner {
    @Test void t() { Sut.work(); }
  }
}
