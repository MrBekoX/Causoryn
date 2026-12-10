package p;
import org.testng.annotations.*;

@Test public abstract class AbstractRepoTest {
  public void saves() { Sut.work(); }
  public void reads() { Sut.work(); }
}
