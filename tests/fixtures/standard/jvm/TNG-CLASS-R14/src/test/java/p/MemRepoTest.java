package p;
import org.testng.annotations.Test;
import org.testng.annotations.Ignore;

@Test(enabled = Flags.ON)
public class MemRepoTest extends AbstractRepoTest {
  @Override public void saves() { }
  public void own() { Sut.work(); }
}
