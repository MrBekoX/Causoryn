package p;
import org.testng.annotations.*;

@Test
public class MixTest {
  public void a() { Sut.work(); }
  @Test(enabled = false) public void off() { }
}
