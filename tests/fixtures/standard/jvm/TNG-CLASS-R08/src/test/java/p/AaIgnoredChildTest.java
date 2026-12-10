package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

@Ignore
public class AaIgnoredChildTest extends ZzBaseTest {
  @Test
  public void mine() { Sut.work(); }
}
