package p;
import org.testng.annotations.*;

public class HolderTest {
  public static class In {
    @Test public void t() { Sut.work(); }
  }
}
