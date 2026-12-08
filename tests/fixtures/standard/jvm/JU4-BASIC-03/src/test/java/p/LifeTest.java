package p;
import org.junit.*;

public class LifeTest {
  @BeforeClass public static void bc() { }
  @Before public void b() { }
  @After public void a() { }
  @AfterClass public static void ac() { }
  @Test public void t() { Sut.work(); }
}
