package p;
import org.testng.annotations.Test;
import org.testng.annotations.Ignore;

@Test(enabled = false)
public class MemRepoTest extends AbstractRepoTest {
  public void mem() { Sut.work(); }
}
