package p;
import org.testng.annotations.*;

@Test
public class ClassLevelTest {
  public void a() { Sut.work(); }
  public void b() { Sut.work(); }
  void packagePrivate() { }
}
