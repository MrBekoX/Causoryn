package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

@Test
public class ClassLevelTest {
  @Ignore
  public void ignoredPlain() { Sut.work(); }

  public void runs() { Sut.work(); }
}
