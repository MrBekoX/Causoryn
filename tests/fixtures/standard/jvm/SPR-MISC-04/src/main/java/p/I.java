package p;
import org.springframework.web.bind.annotation.*;

@RestController
public interface I {
  @GetMapping("/x") default String x() { return ""; }
}
