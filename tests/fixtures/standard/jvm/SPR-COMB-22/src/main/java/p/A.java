package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/orgs/{org}")
public class A {
  @GetMapping("/repos/{repo}") public String o() { return ""; }
}
