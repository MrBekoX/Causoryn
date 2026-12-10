package p;
import org.testng.annotations.Test;
public class ConstEnabled {
  static final boolean OFF = false;
  @Test(enabled = OFF) public void viaConst() { Sut.work(); }
  @Test(enabled = true) public void literal() { Sut.work(); }
}
