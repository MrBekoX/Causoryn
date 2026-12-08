package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping(path = "/a", method = RequestMethod.POST)
public class A {
  @GetMapping("/b") public String b() { return ""; }
}
