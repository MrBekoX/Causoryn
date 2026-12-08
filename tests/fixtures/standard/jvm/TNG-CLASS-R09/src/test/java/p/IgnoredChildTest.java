package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

@Ignore
public class IgnoredChildTest extends ConcreteBaseTest {
  @Test
  public void mine() { Sut.work(); }
}
