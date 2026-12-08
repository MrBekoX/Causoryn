package p;
import org.junit.jupiter.api.*;

public class PrivTest {
  @Test private void p() { Sut.work(); }
  @Test void ok() { Sut.work(); }
}
