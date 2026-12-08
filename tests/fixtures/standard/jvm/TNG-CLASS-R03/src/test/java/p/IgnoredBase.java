package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;
@Ignore
public class IgnoredBase {
  @Test public void inIgnoredBase() { Sut.work(); }
}
