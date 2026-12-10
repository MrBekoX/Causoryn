package p;
import org.testng.annotations.Test;

@Test
public class G1 {
  public static <T> void main(T[] args) { Sut.work(); }
  public void keep() { Sut.work(); }
}
