package p;

import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

@Ignore
public class IgnoredTest {
  @Test
  public void a() { Sut.work(); }
}
