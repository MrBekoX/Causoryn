package p;
import org.testng.annotations.*;

public class OffTest {
  @Test(enabled = false) public void off() { Sut.work(); }
  @Test public void on() { Sut.work(); }
}
