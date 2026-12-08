package p;
import org.junit.jupiter.api.*;

public class ConcreteTest extends BaseTest {
  @Test void own() { Sut.work(); }
}
