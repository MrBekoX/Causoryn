package p;
import org.springframework.web.bind.annotation.*;

public class Base {
  @GetMapping("/x") public String x() { return ""; }
}
