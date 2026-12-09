package p;
import org.testng.annotations.Test;

@Test
public class Statics {
  public static void run() { Sut.work(); }
  public static final void fin() { Sut.work(); }
  public void plain() { Sut.work(); }
  static void pkgStatic() { Sut.work(); }
  private static void privStatic() { Sut.work(); }
}
