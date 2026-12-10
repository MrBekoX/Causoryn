package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @ApiGet(path = "/x") public String x() { return ""; }
}
