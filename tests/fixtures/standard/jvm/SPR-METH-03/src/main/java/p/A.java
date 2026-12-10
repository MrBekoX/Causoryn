package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @RequestMapping("/x") public String x() { return ""; }
}
