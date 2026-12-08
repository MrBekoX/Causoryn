package p;
import org.springframework.web.bind.annotation.*;

@Web
public class A {
  @GetMapping("/x") public String x() { return ""; }
}
