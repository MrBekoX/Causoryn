package p;
import org.testng.annotations.*;
@Test
public class ClassLevel {
  public void plain() { Sut.work(); }
  @Ignore public void skipped() { Sut.work(); }
}
