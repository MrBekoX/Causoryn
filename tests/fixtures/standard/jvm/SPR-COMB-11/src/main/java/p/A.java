package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping(path = "/a")
public class A {
  @RequestMapping(value = "/b", method = RequestMethod.GET) public String b() { return ""; }
  @GetMapping(path = "/c") public String c() { return ""; }
  @GetMapping(value = "/d") public String d() { return ""; }
}
