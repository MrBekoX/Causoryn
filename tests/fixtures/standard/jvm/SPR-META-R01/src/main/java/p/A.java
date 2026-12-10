package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @Endpoint("/x") public String x() { return ""; }
  @Endpoint(value = "/y", method = RequestMethod.POST) public String y() { return ""; }
}
