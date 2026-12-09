package p;
import org.junit.jupiter.api.Nested;

abstract class BaseOuterTest {
  @Nested class InMemory extends AbstractContractTest { }
}
