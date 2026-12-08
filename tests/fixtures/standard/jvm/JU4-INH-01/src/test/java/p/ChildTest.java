package p;
import org.junit.*;

public class ChildTest extends BaseTest {
  @Test public void own() { Sut.work(); }
}
