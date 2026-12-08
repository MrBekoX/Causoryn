package p;
import org.junit.jupiter.api.Test;

public abstract class RepositoryContractTest {
  @Test
  void savesEntity() { Sut.work(); }

  @Test
  void deletesEntity() { Sut.work(); }
}
