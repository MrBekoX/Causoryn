package p;
import org.testng.annotations.Test;

@Test
public class OnSubTest extends OffBase {
  public void own() { Sut.work(); }
}
