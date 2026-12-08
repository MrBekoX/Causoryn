package p;
import org.junit.jupiter.api.*;

public abstract class BaseTest {
  @Test void shared() { Sut.work(); }
}
