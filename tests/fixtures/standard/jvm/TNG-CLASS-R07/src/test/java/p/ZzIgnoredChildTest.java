package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

@Ignore
public class ZzIgnoredChildTest extends AaBaseTest {
  @Test
  public void mine() { Sut.work(); }
}
