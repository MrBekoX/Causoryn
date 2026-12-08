package p;
import org.testng.annotations.*;

public abstract class BaseTest {
  @Test public void shared() { Sut.work(); }
}
