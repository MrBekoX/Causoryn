package p;
import org.testng.annotations.Test;

@Test
public class G3 {
  public static <T, U extends T> void main(U[] args) { Sut.work(); }
  public void keep() { Sut.work(); }
}
