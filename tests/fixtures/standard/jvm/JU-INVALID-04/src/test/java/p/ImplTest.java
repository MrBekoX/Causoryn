package p;
import org.junit.jupiter.api.*;

public class ImplTest extends AbsTest {
  void a() { Sut.work(); }
  @Test void b() { Sut.work(); }
}
