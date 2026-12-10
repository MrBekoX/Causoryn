package p;
import org.springframework.web.bind.annotation.*;

@ApiController
public class A {
  @GetMapping("/x") public String x() { return ""; }
}
