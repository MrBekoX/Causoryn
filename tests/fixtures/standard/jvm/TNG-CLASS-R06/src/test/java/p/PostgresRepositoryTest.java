package p;
import org.testng.annotations.Ignore;
import org.testng.annotations.Test;

@Ignore("needs a running database")
public class PostgresRepositoryTest extends AbstractRepositoryTest {
  @Test
  public void usesJsonb() { Sut.work(); }
}
