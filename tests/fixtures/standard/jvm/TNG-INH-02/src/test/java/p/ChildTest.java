package p;
import org.testng.annotations.*;

public class ChildTest extends BaseTest {
  public void own() { Sut.work(); }
}
