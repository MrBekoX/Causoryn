package p;
import org.testng.annotations.Test;

@Test
public class G2 {
  public static <T extends Number> void main(T[] args) { Sut.work(); }
}
