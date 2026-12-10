package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping(path = "/x", params = "a") public String a() { return ""; }
  @GetMapping(path = "/x", params = "b") public String b() { return ""; }
  @PostMapping(path = "/y", consumes = "application/json", produces = "application/json") public String y() { return ""; }
}
