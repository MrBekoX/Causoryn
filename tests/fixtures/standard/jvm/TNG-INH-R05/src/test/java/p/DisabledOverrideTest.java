package p;
import org.testng.annotations.Test;

public class DisabledOverrideTest extends EnabledBase {
  @Override
  @Test(enabled = false)
  public void check() { Sut.work(); }
}
