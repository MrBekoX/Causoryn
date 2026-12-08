package p;
import org.testng.annotations.*;

public class BTest {
  @Test(groups = "fast") public void a() { Sut.work(); }
  @Test(dependsOnMethods = "a") public void b() { Sut.work(); }
  @Test(invocationCount = 2) public void c() { Sut.work(); }
  @Test(expectedExceptions = IllegalStateException.class) public void d() { throw new IllegalStateException(); }
  @Test(dataProvider = "d", dataProviderClass = D.class) public void e(int i) { Sut.work(); }
}
