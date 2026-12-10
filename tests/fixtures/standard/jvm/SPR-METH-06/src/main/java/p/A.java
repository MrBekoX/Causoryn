package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @RequestMapping(value = "/h", method = RequestMethod.HEAD) public void h() { }
  @RequestMapping(value = "/o", method = RequestMethod.OPTIONS) public void o() { }
  @RequestMapping(value = "/t", method = RequestMethod.TRACE) public void t() { }
}
