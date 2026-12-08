package p;

import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

public class PartlyTest {
  @Ignore
  @Test
  public void skipped() { Sut.work(); }

  @Test
  public void runs() { Sut.work(); }
}
