package p;
import org.testng.annotations.Test;

@Test(enabled = false)
public class ReadOnlyTest extends AbstractContractTest {
  @Override
  public void deletes() { }
}
