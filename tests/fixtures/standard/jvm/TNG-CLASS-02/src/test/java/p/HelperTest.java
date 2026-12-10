package p;
import org.testng.annotations.*;

@Test
public class HelperTest {
  public void real() { Sut.work(); }
  public void helper() { }
}
