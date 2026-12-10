package p;
import org.junit.jupiter.api.*;

public class OuterTest {
  @Test void top() { Sut.work(); }
  @Nested class Inner {
    @Test void mid() { Sut.work(); }
    @Nested class Deep {
      @Test void bottom() { Sut.work(); }
    }
  }
}
