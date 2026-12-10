package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping("/x") public String x() { return ""; }
  @GetMapping("/x/{id}") public String x(@PathVariable String id) { return ""; }
}
