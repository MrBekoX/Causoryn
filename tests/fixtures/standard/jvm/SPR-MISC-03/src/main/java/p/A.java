package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping("/x") public static String x() { return ""; }
}
