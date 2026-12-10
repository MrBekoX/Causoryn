package p;
import org.junit.jupiter.api.*;
import org.junit.jupiter.params.*;
import org.junit.jupiter.params.provider.*;

public class WildTest {
  @Test void t() { Sut.work(); }
  @ParameterizedTest @ValueSource(strings = "a") void p(String s) { Sut.work(); }
}
