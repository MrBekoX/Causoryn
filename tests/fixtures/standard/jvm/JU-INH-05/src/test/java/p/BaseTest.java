package p;
import org.junit.jupiter.api.*;

public class BaseTest {
  @Test void shared() { Sut.work(); }
}
