package p;
import org.testng.annotations.*;

@Test
public abstract class BaseTest {
  public void shared() { Sut.work(); }
}
