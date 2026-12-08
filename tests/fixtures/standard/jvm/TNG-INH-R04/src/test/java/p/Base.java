package p;
import org.testng.annotations.Test;

public abstract class Base {
  @Test public void a() { Sut.work(); }
  @Test public void b() { Sut.work(); }
  @Test public void c() { Sut.work(); }
  @Test public void d() { Sut.work(); }
  @Test public void e() { Sut.work(); }
  @Test public void f(int x) { Sut.work(); }
}
