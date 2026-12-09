package p;
import org.testng.annotations.Test;

public abstract class AbstractContractTest {
  @Test
  public void saves() { Sut.work(); }

  @Test
  public void deletes() { Sut.work(); }
}
