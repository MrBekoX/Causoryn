package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping(path = "/a", method = RequestMethod.GET)
public class A {
  @RequestMapping("/b") public String b() { return ""; }
}
