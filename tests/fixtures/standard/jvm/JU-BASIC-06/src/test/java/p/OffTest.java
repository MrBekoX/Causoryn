package p;
import org.junit.jupiter.api.*;

public class OffTest {
  @Disabled @Test void off() { Sut.work(); }
  @Test void on() { Sut.work(); }
}
