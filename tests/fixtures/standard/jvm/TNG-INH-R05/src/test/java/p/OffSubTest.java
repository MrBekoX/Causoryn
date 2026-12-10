package p;
import org.testng.annotations.Test;

@Test(enabled = false)
public class OffSubTest extends OnBase {
  public void subPlain() { Sut.work(); }
}
