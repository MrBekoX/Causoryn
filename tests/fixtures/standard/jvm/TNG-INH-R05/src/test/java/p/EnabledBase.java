package p;
import org.testng.annotations.Test;

public abstract class EnabledBase {
  @Test
  public void check() { Sut.work(); }
}
