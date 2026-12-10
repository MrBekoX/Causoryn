package p;
import org.springframework.web.bind.annotation.*;

public class Outer {
  @RestController
  @RequestMapping("/n")
  public static class Inner {
    @GetMapping("/x") public String x() { return ""; }
  }
}
