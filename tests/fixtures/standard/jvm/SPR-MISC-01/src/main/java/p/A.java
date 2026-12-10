package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping("/x") String x() { return ""; }
}
