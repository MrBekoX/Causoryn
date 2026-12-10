package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping("/users/{id:\\d+}") public String o() { return ""; }
}
