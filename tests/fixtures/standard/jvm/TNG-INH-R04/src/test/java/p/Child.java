package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

public class Child extends Base {
  @Override public void a() { }
  @Override @Test public void b() { }
  @Override @Test(enabled = false) public void c() { }
  @Override @Ignore public void d() { }
  public void f(String s) { }
}
