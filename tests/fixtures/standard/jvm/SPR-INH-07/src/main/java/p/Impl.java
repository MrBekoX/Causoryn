package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class Impl implements Api {
  @GetMapping("/x") public String x() { return ""; }
}
