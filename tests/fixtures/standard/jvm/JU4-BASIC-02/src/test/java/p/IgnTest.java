package p;
import org.junit.*;

public class IgnTest {
  @Ignore @Test public void i() { Sut.work(); }
  @Test public void t() { Sut.work(); }
}
