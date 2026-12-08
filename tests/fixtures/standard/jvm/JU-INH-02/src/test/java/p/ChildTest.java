package p;
import org.junit.jupiter.api.*;

public class ChildTest extends BaseTest {
  @Test void own() { Sut.work(); }
}
