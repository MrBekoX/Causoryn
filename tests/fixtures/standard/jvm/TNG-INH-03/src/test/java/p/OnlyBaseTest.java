package p;
import org.testng.annotations.*;

public abstract class OnlyBaseTest {
  @Test public void shared() { Sut.work(); }
}
