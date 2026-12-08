package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @RequestMapping(value = "/x", method = {RequestMethod.GET, RequestMethod.POST, RequestMethod.PUT}) public String x() { return ""; }
}
