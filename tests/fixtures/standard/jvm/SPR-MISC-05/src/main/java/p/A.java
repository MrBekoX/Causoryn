package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @GetMapping("/x") public String x() { return ""; }
}
class Helper {
  @GetMapping("/h") public String h() { return ""; }
}
