package p;
import org.testng.annotations.Test;
import org.testng.annotations.Ignore;

@Test
public class SubRepoTest extends MemRepoTest {
  public void more() { Sut.work(); }
}
