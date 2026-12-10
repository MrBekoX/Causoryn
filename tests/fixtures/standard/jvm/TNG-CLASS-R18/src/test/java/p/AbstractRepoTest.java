package p;
import org.testng.annotations.Test;
import org.testng.annotations.Ignore;

@Test(enabled = false)
public abstract class AbstractRepoTest {
  public void saves() { Sut.work(); }
}
