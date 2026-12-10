package base;
import org.junit.jupiter.api.*;
import p.Sut;

public abstract class BaseTest {
  @Test public void shared() { Sut.work(); }
}
