package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping("/users/{id:[0-9]+}") public String o() { return ""; }
}
