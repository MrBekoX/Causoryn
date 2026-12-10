package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @RequestMapping(value = "/x", method = RequestMethod.GET) public String x() { return ""; }
  @RequestMapping(value = "/y", method = {RequestMethod.POST}) public String y() { return ""; }
}
