package p;
import org.springframework.web.bind.annotation.*;

@Api(path = "/b")
public class B {
  @GetMapping("/y") public String y() { return ""; }
}
