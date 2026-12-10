package p;
import org.testng.annotations.Test;

@Test(enabled = false)
public class OffTest {
  public void plain() { Sut.work(); }

  @Test
  public void annotated() { Sut.work(); }

  @Test(groups = "fast")
  public void grouped() { Sut.work(); }
}
