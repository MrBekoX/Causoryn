package p;
import org.testng.annotations.Test;
public class ChildOfIgnored extends IgnoredBase {
  @Test public void inChild() { Sut.work(); }
}
