package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping("/x") public String x() { return ""; }
  @GetMapping("y") public String y() { return ""; }
}
