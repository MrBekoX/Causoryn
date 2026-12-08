package p;
import org.testng.annotations.Test;

public abstract class AbstractRepositoryTest {
  @Test
  public void savesEntity() { Sut.work(); }
}
