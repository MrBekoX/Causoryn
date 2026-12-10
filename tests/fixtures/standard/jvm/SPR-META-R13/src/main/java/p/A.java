package p;
import org.springframework.web.bind.annotation.*;

@Api("/a")
public class A {
  @GetMapping("/x") public String x() { return ""; }
}
