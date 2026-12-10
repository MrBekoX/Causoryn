package p;
import org.testng.annotations.*;

public class CfgTest {
  @BeforeClass public void bc() { }
  @AfterClass public void ac() { }
  @BeforeMethod public void bm() { }
  @AfterMethod public void am() { }
  @Test public void t() { Sut.work(); }
}
