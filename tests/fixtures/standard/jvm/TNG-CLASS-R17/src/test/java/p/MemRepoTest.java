package p;
import org.testng.annotations.Test;
import org.testng.annotations.Ignore;

@Test
public class MemRepoTest extends AbstractRepoTest {
  @Test(enabled = false) @Override public void saves() { }
}
