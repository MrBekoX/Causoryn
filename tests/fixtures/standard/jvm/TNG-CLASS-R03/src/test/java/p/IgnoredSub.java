package p;
import org.testng.annotations.Ignore;
@Ignore
public class IgnoredSub extends BaseTest {
  @org.testng.annotations.Test public void inSub() { Sut.work(); }
}
