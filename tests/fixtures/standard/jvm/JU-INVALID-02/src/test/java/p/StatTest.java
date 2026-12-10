package p;
import org.junit.jupiter.api.*;

public class StatTest {
  @Test static void s() { Sut.work(); }
  @Test void ok() { Sut.work(); }
}
