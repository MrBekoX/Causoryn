package p;
import org.junit.*;

public abstract class BaseTest {
  @Test public void shared() { Sut.work(); }
}
