package p;
import org.testng.annotations.Test;


public class Mth {
  @Test public static void main(String[] args) { Sut.work(); }
  @Test public static void other() { Sut.work(); }
  @Test public void main(Object a, int b) { Sut.work(); }
}
