package p;
import org.junit.jupiter.api.Disabled;

class ReadOnlyRepositoryTest extends RepositoryContractTest {
  @Override
  @Disabled("read-only store")
  void deletesEntity() { }
}
