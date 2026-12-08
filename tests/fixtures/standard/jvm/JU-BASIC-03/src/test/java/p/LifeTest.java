package p;
import org.junit.jupiter.api.*;

public class LifeTest {
  @BeforeAll static void ba() { }
  @AfterAll static void aa() { }
  @BeforeEach void be() { }
  @AfterEach void ae() { }
  @Test void t() { Sut.work(); }
}
