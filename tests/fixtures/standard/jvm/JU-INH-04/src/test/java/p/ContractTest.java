package p;
import org.junit.jupiter.api.*;

public interface ContractTest {
  @Test default void contract() { Sut.work(); }
}
