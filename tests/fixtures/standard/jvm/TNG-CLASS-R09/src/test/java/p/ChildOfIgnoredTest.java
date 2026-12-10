package p;
import org.testng.annotations.Test;

public class ChildOfIgnoredTest extends IgnoredBase {
  @Test
  public void own() { Sut.work(); }
}
