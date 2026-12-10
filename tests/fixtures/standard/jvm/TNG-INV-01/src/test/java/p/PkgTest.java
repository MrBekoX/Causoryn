package p;
import org.testng.annotations.*;

public class PkgTest {
  @Test void pkg() { Sut.work(); }
  @Test protected void prot() { Sut.work(); }
  @Test private void priv() { Sut.work(); }
}
