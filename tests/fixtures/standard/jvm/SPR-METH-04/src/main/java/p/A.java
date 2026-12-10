package p;
import static org.springframework.web.bind.annotation.RequestMethod.GET;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @RequestMapping(value = "/x", method = GET) public String x() { return ""; }
}
