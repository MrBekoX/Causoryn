package p;
import org.testng.annotations.Test;

@Test(enabled = false)
public abstract class OffBase {
  public void inheritedPlain() { Sut.work(); }

  @Test
  public void inheritedAnnotated() { Sut.work(); }
}
