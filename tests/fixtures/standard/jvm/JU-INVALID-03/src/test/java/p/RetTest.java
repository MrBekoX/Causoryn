package p;
import org.junit.jupiter.api.*;

public class RetTest {
  @Test int r() { Sut.work(); return 1; }
  @Test void ok() { Sut.work(); }
}
