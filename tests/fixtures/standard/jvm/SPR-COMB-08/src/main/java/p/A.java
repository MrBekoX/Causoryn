package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/")
public class A {
  @GetMapping("/") public String root() { return ""; }
  @GetMapping("/x") public String x() { return ""; }
}
