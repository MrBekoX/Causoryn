package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/s")
public class Sub extends Base {
  @Override public String x() { return "s"; }
}
