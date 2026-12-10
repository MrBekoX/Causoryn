package p;
import org.junit.jupiter.api.*;

public class ATest {
  @Test public void pub() { Sut.work(); }
  @Test void pkg() { Sut.work(); }
  @Test protected void prot() { Sut.work(); }
}
