package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  static final String BASE = "/api";
  @GetMapping(BASE + "/x") public String x() { return ""; }
  @GetMapping(Paths.USERS) public String users() { return ""; }
}
class Paths { static final String USERS = "/users"; }
