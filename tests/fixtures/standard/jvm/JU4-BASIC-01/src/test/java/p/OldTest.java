package p;
import org.junit.*;

public class OldTest {
  @Test public void a() { Sut.work(); }
  @Test(expected = IllegalStateException.class) public void b() { throw new IllegalStateException(); }
  @Test(timeout = 1000) public void c() { Sut.work(); }
}
