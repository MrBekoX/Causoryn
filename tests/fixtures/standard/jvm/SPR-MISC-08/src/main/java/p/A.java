package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  /** doc */
  @GetMapping("/x") // trailing comment
  /* block */ public final String x() { return ""; }
}
