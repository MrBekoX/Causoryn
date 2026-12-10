package p;
import org.junit.jupiter.api.*;

public class OverTest {
  @Test void a() { Sut.work(); }
  @Test void a(TestInfo info) { Sut.work(); }
}
