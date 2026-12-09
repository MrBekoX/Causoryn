package p;
import org.testng.annotations.Test;

@Test
public abstract class AbstractContractTest {
  public void saves() { Sut.work(); }
}
