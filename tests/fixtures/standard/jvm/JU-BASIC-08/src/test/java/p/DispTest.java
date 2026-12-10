package p;
import org.junit.jupiter.api.*;

@DisplayName("A class")
public class DispTest {
  @Test @DisplayName("does it") @Tag("slow") void doesIt() { Sut.work(); }
}
