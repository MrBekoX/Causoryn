package p;
import org.testng.annotations.*;

public class ChildTest extends BaseTest {
  @Test public void own() { Sut.work(); }
}
