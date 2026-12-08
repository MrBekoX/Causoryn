package p;
import org.testng.annotations.Test;

public class AaBaseTest {
  @Test
  public void shared() { Sut.work(); }
}
