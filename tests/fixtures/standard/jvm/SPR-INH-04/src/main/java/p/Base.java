package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/base")
public abstract class Base {
  @GetMapping("/x") public String x() { return ""; }
}
