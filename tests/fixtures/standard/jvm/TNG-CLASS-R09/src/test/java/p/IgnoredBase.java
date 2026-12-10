package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

@Ignore
public abstract class IgnoredBase {
  @Test
  public void fromBase() { Sut.work(); }
}
