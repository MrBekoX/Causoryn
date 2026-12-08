package p;
import org.springframework.web.bind.annotation.*;

@Api("/v2")
public class A {
  @GetMapping("/x") public String x() { return ""; }
}
