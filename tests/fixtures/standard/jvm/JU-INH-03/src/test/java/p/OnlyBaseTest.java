package p;
import org.junit.jupiter.api.*;

public abstract class OnlyBaseTest {
  @Test void shared() { Sut.work(); }
}
